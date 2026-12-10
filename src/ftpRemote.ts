import { Client } from 'basic-ftp';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { FileStat } from './conflict';
import { RemoteEntry, RemoteFs, TMP_EXT, isRetryable, safeName } from './remote';

export interface FtpOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  secure: boolean; // FTPS แบบ explicit (AUTH TLS)
  /** TOFU: รับ fingerprint256 ของใบรับรอง คืน false = ไม่ยอมต่อ */
  certVerifier?: (fingerprint: string) => boolean;
}

// reply ถาวรของเซิร์ฟเวอร์ที่ไม่ยอม rename ทับไฟล์ที่มีอยู่ (เช่น IIS) ไม่ใช่ error ของ connection
const isOverwriteRefused = (e: any) => typeof e?.code === 'number' && e.code >= 500 && /already exists\.?$/i.test(String(e.message));

export class FtpRemote implements RemoteFs {
  private client?: Client;
  private tail: Promise<unknown> = Promise.resolve();
  // client ของงานที่กำลังรัน: คำสั่งที่เรียกจากในงานนั้น (beforeRename → stat) รันเลย ไม่งั้นรอคิวตัวเองจน deadlock
  private current = new AsyncLocalStorage<Client>();
  onOffline?: (offline: boolean) => void;

  constructor(
    private opts: FtpOptions,
    private root: string,
    private sleep = (ms: number) => new Promise(r => setTimeout(r, ms)),
    private newClient = () => new Client(10_000),
  ) {}

  abs(rel: string) {
    return posix.join(this.root, rel);
  }

  private async connect(): Promise<Client> {
    if (this.client && !this.client.closed) return this.client;
    const c = (this.client = this.newClient());
    const { host, port, username, password, secure, certVerifier } = this.opts;
    await c.connect(host, port);
    if (secure) {
      // ใบรับรองของเซิร์ฟเวอร์ทั่วไปมัก self-signed หรือออกให้ชื่ออื่น จึงไม่ตรวจแบบ CA แต่จำ fingerprint แบบ host key ของ SSH แทน
      await c.useTLS({ host, rejectUnauthorized: false, checkServerIdentity: () => undefined }).catch(e => { throw Object.assign(e, { tlsFailed: true }); });
      // ตรวจก่อน login: ถ้าเป็นเครื่องปลอม รหัสผ่านต้องไม่ถูกส่งไป
      const fp = (c.ftp.socket as TLSSocket).getPeerCertificate().fingerprint256;
      if (certVerifier && !certVerifier(fp)) {
        c.close();
        throw new Error(`Host denied: ใบรับรอง FTPS ของ ${host} ไม่ตรงกับที่จำไว้ (${fp})`);
      }
    }
    await c.login(username, password);
    await c.useDefaultSettings();
    return c;
  }

  private drop() {
    this.client?.close();
    this.client = undefined;
  }

  /** basic-ftp รันได้ทีละงาน: ทุกงานต่อคิวเดียวกัน retry เฉพาะ error ของ connection แบบเดียวกับ Remote */
  private run<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    const inside = this.current.getStore();
    if (inside) return fn(inside); // error ขึ้นไปให้งานข้างนอก retry ทั้งงาน
    const task = this.tail.then(() => this.attempt(fn));
    this.tail = task.catch(() => {});
    return task;
  }

  private async attempt<T>(fn: (c: Client) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let c: Client | undefined;
      try {
        c = await this.connect();
        const result = await this.current.run(c, () => fn(c!));
        this.onOffline?.(false);
        return result;
      } catch (e) {
        const retryable = isRetryable(e);
        if (retryable || !c) this.drop(); // connection ใช้ไม่ได้ (หลุด หรือ connect/login ไม่สำเร็จ)
        if (!retryable) throw e;
        if (attempt >= 3) { this.onOffline?.(true); throw e; }
        await this.sleep(1000 * 2 ** attempt);
      }
    }
  }

  private async statOf(c: Client, path: string): Promise<FileStat | undefined> {
    try {
      const size = await c.size(path);
      return { mtime: (await c.lastMod(path)).getTime(), size }; // MDTM ละเอียดระดับวินาที เท่ากับ modify ของ MLSD ใน list
    } catch (e: any) {
      if (e?.code === 550) return undefined; // ไม่มีไฟล์ หรือเป็นโฟลเดอร์
      throw e;
    }
  }

  stat(rel: string): Promise<FileStat | undefined> {
    return this.run(c => this.statOf(c, this.abs(rel)));
  }

  get(rel: string): Promise<Buffer> {
    return this.run(async c => {
      // ถามก่อนว่ามีไฟล์ไหม: RETR ไฟล์ที่ไม่มี เซิร์ฟเวอร์ตอบ 550 แล้วตัด data connection ที่เปิดรอไว้
      // basic-ftp จะได้ 550 หรือ error ของ socket แล้วแต่อะไรมาก่อน ซึ่งอย่างหลังดูเหมือนเน็ตหลุด
      await c.size(this.abs(rel));
      const chunks: Buffer[] = [];
      await c.downloadTo(new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } }), this.abs(rel));
      return Buffer.concat(chunks);
    });
  }

  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat> {
    const dst = this.abs(rel);
    const tmp = `${dst}.${randomBytes(4).toString('hex')}${TMP_EXT}`;
    return this.run(async c => {
      await c.ensureDir(posix.dirname(dst)); // เปลี่ยน cwd: ทุกคำสั่งในไฟล์นี้จึงใช้ path เต็ม
      try {
        await c.uploadFrom(Readable.from(data), tmp);
        await beforeRename();
        try {
          await c.rename(tmp, dst);
        } catch (e) {
          // เฉพาะเซิร์ฟเวอร์ที่ไม่ยอม rename ทับ: ลบของเดิมก่อนแล้ว rename error อื่น (หลุด, ไม่มีสิทธิ์) ห้ามลบไฟล์จริง
          if (!isOverwriteRefused(e)) throw e;
          await c.remove(dst);
          await c.rename(tmp, dst);
        }
      } catch (e) {
        await c.remove(tmp).catch(() => {});
        throw e;
      }
      const s = await this.statOf(c, dst);
      if (!s) throw new Error(`${rel} หายไปหลังอัปโหลด`);
      return s;
    });
  }

  writeFile(rel: string, data: Buffer): Promise<void> {
    return this.run(async c => {
      await c.ensureDir(posix.dirname(this.abs(rel)));
      await c.uploadFrom(Readable.from(data), this.abs(rel));
    });
  }

  delete(rel: string): Promise<void> {
    return this.run(async c => { await c.remove(this.abs(rel)); });
  }

  list(relDir: string): Promise<RemoteEntry[]> {
    return this.run(async c => {
      await c.cd(this.abs(relDir)); // โฟลเดอร์ไม่มี → 550 ทาง control connection (เหตุผลเดียวกับ get)
      return (await c.list(this.abs(relDir)))
        .filter(f => (f.isFile || f.isDirectory) && safeName(f.name))
        // ไม่มีเวลา (เซิร์ฟเวอร์ไม่มี MLSD) → NaN ซึ่งไม่เท่ากับ stat ใด จึงไปเทียบ hash แทน
        .map(f => ({ rel: posix.join(relDir, f.name), isDir: f.isDirectory, stat: { mtime: f.modifiedAt?.getTime() ?? NaN, size: f.size } }));
    });
  }

  async end(): Promise<void> {
    this.drop();
  }
}
