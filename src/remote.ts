import SftpClient from 'ssh2-sftp-client';
import { posix } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FileStat } from './conflict';

export interface ConnectOptions {
  host: string;
  port: number;
  username: string;
  privateKey?: Buffer;
  password?: string;
  hostVerifier?: (key: Buffer) => boolean;
}

export interface RemoteEntry { rel: string; isDir: boolean; stat: FileStat }

/** สิ่งที่ส่วนอื่นใช้คุยกับเซิร์ฟเวอร์ มีสองตัว: Remote (SFTP) และ FtpRemote (FTP/FTPS) */
export interface RemoteFs {
  onOffline?: (offline: boolean) => void;
  stat(rel: string): Promise<FileStat | undefined>;
  /** ไฟล์ไม่มี → error ที่ readMeta รู้จัก (code 2/ENOENT ของ SFTP, 550 ของ FTP) */
  get(rel: string): Promise<Buffer>;
  /** อัปโหลดเป็น .sftp-tmp ก่อน เรียก beforeRename (โยน error เพื่อยกเลิก) แล้วค่อย rename ทับ คืน stat หลัง rename */
  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat>;
  writeFile(rel: string, data: Buffer): Promise<void>;
  delete(rel: string): Promise<void>;
  list(relDir: string): Promise<RemoteEntry[]>;
  end(): Promise<void>;
}

export const TMP_EXT = '.sftp-tmp';

const RETRY_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTCONN', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ERR_NOT_CONNECTED',
  'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN']); // เน็ตหลุด/DNS ล้ม: ต่อใหม่ได้เมื่อเน็ตกลับมา
// ข้อความ connection หลุดของ ssh2-sftp-client/ssh2 ซึ่งขึ้นต้นหลัง "name: " เสมอ และของ basic-ftp ซึ่งเป็นข้อความทั้งก้อน (reply ของ FTP ขึ้นต้นด้วยเลข)
// จึงไม่ไปตรงกับชื่อไฟล์ใน path
const RETRY_TEXT = /(^|: )((No SFTP connection|Not connected|Unexpected (end|close) event|No response from server|Timed out while waiting for handshake)\b|Client is closed|Server sent FIN packet|Server closed connection unexpectedly|Socket closed due to transmission error|Timeout (\((control|data) socket\)|when trying to open data connection))/i;
/** retry เฉพาะ error ของ connection (ต่อใหม่แล้วอาจหาย) รวม FTP 421 (เซิร์ฟเวอร์ปิด connection) ส่วน 530/550 ฯลฯ ไม่ retry */
export const isRetryable = (e: any) => e?.retry !== false && (RETRY_CODES.has(e?.code) || e?.code === 421 || RETRY_TEXT.test(String(e?.message ?? e)));

/**
 * rename ทับไม่ได้: ย้ายของเดิมไปเป็น .bak ก่อน ลบได้เมื่อของใหม่เข้าที่แล้วเท่านั้น ถ้าไม่สำเร็จย้ายของเดิมกลับ
 * ย้ายกลับไม่ได้ → error ที่บอกชื่อไฟล์เดิม และห้าม retry (retry: false): retry จะเห็นไฟล์หายแล้วตัดสินผิด
 */
export async function renameAside(ops: { rename(from: string, to: string): Promise<unknown>; remove(path: string): Promise<unknown> }, rel: string, tmp: string, dst: string) {
  const bak = `${dst}.${randomBytes(4).toString('hex')}.bak${TMP_EXT}`;
  // ตอบกลับหายระหว่างย้าย: เซิร์ฟเวอร์อาจย้ายไปแล้ว ห้าม retry (retry จะเห็นไฟล์หาย) และบอกว่าไฟล์เดิมอาจอยู่ที่ไหน
  await ops.rename(dst, bak).catch((e: any) => {
    throw Object.assign(new Error(`${rel}: ย้ายไฟล์เดิมออกไม่สำเร็จ ถ้าไฟล์หายจากเซิร์ฟเวอร์ให้ดูที่ ${bak} (${e?.message ?? e})`), { retry: false });
  });
  try {
    await ops.rename(tmp, dst);
  } catch (e: any) {
    await ops.rename(bak, dst).catch(() => {
      throw Object.assign(new Error(`${rel}: ย้ายไฟล์เข้าที่ไม่สำเร็จ ไฟล์เดิมบนเซิร์ฟเวอร์อยู่ที่ ${bak} (${e?.message ?? e})`), { retry: false });
    });
    throw e;
  }
  await ops.remove(bak).catch(() => {}); // ของใหม่เข้าที่แล้ว ลบของเดิมไม่ได้ก็แค่เหลือไฟล์ขยะ (ถูก ignore)
}

// ชื่อจากเซิร์ฟเวอร์เชื่อไม่ได้: ห้ามมีตัวแบ่ง path หรือชี้ขึ้นไปนอกโฟลเดอร์
export const safeName = (n: string) => n !== '' && n !== '.' && n !== '..' && !/[/\\]/.test(n);

export class Remote implements RemoteFs {
  private conn?: Promise<SftpClient>;
  onOffline?: (offline: boolean) => void;

  constructor(
    private opts: ConnectOptions,
    private root: string,
    private sleep = (ms: number) => new Promise(r => setTimeout(r, ms)),
    private newClient = () => new SftpClient(),
  ) {}

  abs(rel: string) {
    return posix.join(this.root, rel);
  }

  /** ทุกคนที่เรียกพร้อมกันรอ connection เดียวกัน */
  private connect(): Promise<SftpClient> {
    if (!this.conn) {
      const c = this.newClient();
      const p = c.connect({ ...this.opts, readyTimeout: 10_000 }).then(() => c);
      c.on('close', () => { if (this.conn === p) this.conn = undefined; });
      this.conn = p;
    }
    return this.conn;
  }

  private async run<T>(fn: (c: SftpClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const conn = this.connect();
      let c: SftpClient | undefined;
      try {
        c = await conn;
        const result = await fn(c);
        this.onOffline?.(false);
        return result;
      } catch (e) {
        const retryable = isRetryable(e);
        // connection ใช้ไม่ได้ (หลุด หรือ connect ไม่สำเร็จ): ทิ้งเฉพาะตัวที่ call นี้ใช้
        if (retryable || !c) {
          if (this.conn === conn) this.conn = undefined;
          await c?.end().catch(() => {});
        }
        if (!retryable) throw e;
        if (attempt >= 3) { this.onOffline?.(true); throw e; }
        await this.sleep(1000 * 2 ** attempt);
      }
    }
  }

  stat(rel: string): Promise<FileStat | undefined> {
    return this.run(async c => {
      const s = await c.stat(this.abs(rel)).catch((e: any) => {
        if (e?.code === 'ENOENT') return undefined;
        throw e;
      });
      // stat ตาม symlink: link ไปหาไฟล์นับเป็นไฟล์ โฟลเดอร์ไม่นับ
      return s?.isFile ? { mtime: s.modifyTime, size: s.size } : undefined;
    });
  }

  get(rel: string): Promise<Buffer> {
    return this.run(async c => (await c.get(this.abs(rel))) as Buffer);
  }

  /** อัปโหลดเป็น .sftp-tmp ก่อน เรียก beforeRename (โยน error เพื่อยกเลิก) แล้วค่อย rename ทับ */
  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat> {
    const dst = this.abs(rel);
    const tmp = `${dst}.${randomBytes(4).toString('hex')}${TMP_EXT}`;
    return this.run(async c => {
      await this.ensureDir(c, posix.dirname(dst));
      try {
        await c.put(data, tmp);
        await beforeRename();
        try {
          await c.posixRename(tmp, dst);
        } catch (e: any) {
          // เฉพาะเซิร์ฟเวอร์ที่ไม่มี posix-rename (rename ธรรมดาทับไม่ได้) error อื่น (หลุด, ไม่มีสิทธิ์) ห้ามแตะไฟล์จริง
          if (!/does not support/i.test(String(e?.message))) throw e;
          await renameAside({ rename: (a, b) => c.rename(a, b), remove: f => c.delete(f, true) }, rel, tmp, dst);
        }
      } catch (e) {
        await c.delete(tmp, true).catch(() => {});
        throw e;
      }
      const s = await c.stat(dst);
      return { mtime: s.modifyTime, size: s.size };
    });
  }

  writeFile(rel: string, data: Buffer): Promise<void> {
    return this.run(async c => {
      await this.ensureDir(c, posix.dirname(this.abs(rel)));
      await c.put(data, this.abs(rel));
    });
  }

  delete(rel: string): Promise<void> {
    return this.run(async c => { await c.delete(this.abs(rel), true); });
  }

  list(relDir: string): Promise<RemoteEntry[]> {
    return this.run(async c =>
      (await c.list(this.abs(relDir)))
        .filter(e => (e.type === 'd' || e.type === '-') && safeName(e.name))
        .map(e => ({ rel: posix.join(relDir, e.name), isDir: e.type === 'd', stat: { mtime: e.modifyTime, size: e.size } })),
    );
  }

  async end(): Promise<void> {
    const conn = this.conn;
    this.conn = undefined;
    const c = await conn?.catch(() => undefined);
    await c?.end().catch(() => {});
  }

  private async ensureDir(c: SftpClient, dir: string) {
    const ensure = async () => { if (!(await c.exists(dir))) await c.mkdir(dir, true); };
    await ensure().catch(ensure); // งานอื่นใน pool อาจสร้างโฟลเดอร์ระดับเดียวกันพร้อมกัน: ลองอีกรอบหลังมันสร้างเสร็จ
  }
}
