import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import SftpClient from 'ssh2-sftp-client';
import { Remote } from '../../src/remote';
import { BaseStore } from '../../src/baseStore';
import type { Ctx } from '../../src/transfer';

export const enabled = process.env.SFTP_TEST === '1';
export const opts = { host: '127.0.0.1', port: 2222, username: 'tester', password: 'secret' };
export const newRoot = () => `/upload/t-${randomBytes(4).toString('hex')}`;

export async function makeUser(root: string, user: string): Promise<Ctx> {
  return { remote: new Remote(opts, root), bases: new BaseStore(await mkdtemp(join(tmpdir(), 'tsftp-'))), user };
}

/** ตั้ง mtime ของไฟล์บนเซิร์ฟเวอร์ตรงๆ (ใช้จำลองการแก้ในวินาทีเดียวกัน) */
export async function setMtime(absPath: string, mtimeMs: number) {
  const c = new SftpClient();
  const sftp = await c.connect(opts);
  try {
    await new Promise<void>((res, rej) => sftp.utimes(absPath, mtimeMs / 1000, mtimeMs / 1000, e => (e ? rej(e) : res())));
  } finally {
    await c.end();
  }
}
