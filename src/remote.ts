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

const RETRYABLE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTCONN|EPIPE|No SFTP connection|Not connected|connection lost|ended/i;

export class Remote {
  private client?: SftpClient;
  onOffline?: (offline: boolean) => void;

  constructor(private opts: ConnectOptions, private root: string, private sleep = (ms: number) => new Promise(r => setTimeout(r, ms))) {}

  abs(rel: string) {
    return posix.join(this.root, rel);
  }

  private async run<T>(fn: (c: SftpClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.client) {
          const c = new SftpClient();
          await c.connect({ ...this.opts, readyTimeout: 10_000 });
          c.on('close', () => { if (this.client === c) this.client = undefined; });
          this.client = c;
        }
        const result = await fn(this.client);
        this.onOffline?.(false);
        return result;
      } catch (e: any) {
        const retryable = RETRYABLE.test(`${e?.code ?? ''} ${e?.message ?? e}`);
        if (!retryable) throw e;
        await this.client?.end().catch(() => {});
        this.client = undefined;
        if (attempt >= 3) { this.onOffline?.(true); throw e; }
        await this.sleep(1000 * 2 ** attempt);
      }
    }
  }

  stat(rel: string): Promise<FileStat | undefined> {
    return this.run(async c => {
      if ((await c.exists(this.abs(rel))) !== '-') return undefined;
      const s = await c.stat(this.abs(rel));
      return { mtime: s.modifyTime, size: s.size };
    });
  }

  get(rel: string): Promise<Buffer> {
    return this.run(async c => (await c.get(this.abs(rel))) as Buffer);
  }

  /** อัปโหลดเป็น .tmp ก่อน เรียก beforeRename (โยน error เพื่อยกเลิก) แล้วค่อย rename ทับ */
  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat> {
    const dst = this.abs(rel);
    const tmp = `${dst}.${randomBytes(4).toString('hex')}.tmp`;
    return this.run(async c => {
      await this.ensureDir(c, posix.dirname(dst));
      await c.put(data, tmp);
      try {
        await beforeRename();
        try {
          await c.posixRename(tmp, dst);
        } catch {
          // เซิร์ฟเวอร์ที่ไม่มี posix-rename: ลบของเดิมก่อนแล้ว rename
          await c.delete(dst, true);
          await c.rename(tmp, dst);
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
        .filter(e => e.type === 'd' || e.type === '-')
        .map(e => ({ rel: posix.join(relDir, e.name), isDir: e.type === 'd', stat: { mtime: e.modifyTime, size: e.size } })),
    );
  }

  async end(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    await c?.end().catch(() => {});
  }

  private async ensureDir(c: SftpClient, dir: string) {
    if (!(await c.exists(dir))) await c.mkdir(dir, true);
  }
}
