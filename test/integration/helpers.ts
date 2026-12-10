import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import SftpClient from 'ssh2-sftp-client';
import { Client } from 'basic-ftp';
import { Remote } from '../../src/remote';
import { FtpRemote } from '../../src/ftpRemote';
import { BaseStore } from '../../src/baseStore';
import type { Ctx } from '../../src/transfer';

export const enabled = process.env.SFTP_TEST === '1';
/** ทุก suite รันกับทั้งสอง protocol: SFTP (atmoz/sftp :2222) และ FTPS (ProFTPD :2121) จาก scripts/test-server.ps1 */
export const protocols = ['sftp', 'ftp'] as const;
export type Protocol = (typeof protocols)[number];
export const opts = { host: '127.0.0.1', port: 2222, username: 'tester', password: 'secret' };
const ftpOpts = { host: '127.0.0.1', port: 2121, username: 'tester', password: 'secret', secure: true };
export const newRoot = () => `/upload/t-${randomBytes(4).toString('hex')}`;
/** ข้อความตอนรหัสผิดของแต่ละ protocol */
export const authError: Record<Protocol, RegExp> = { sftp: /authentication/i, ftp: /^530 / };

export function newRemote(p: Protocol, root: string, password = 'secret'): Remote | FtpRemote {
  return p === 'ftp' ? new FtpRemote({ ...ftpOpts, password }, root) : new Remote({ ...opts, password }, root);
}

export async function makeUser(p: Protocol, root: string, user: string): Promise<Ctx & { remote: Remote | FtpRemote }> {
  return { remote: newRemote(p, root), bases: new BaseStore(await mkdtemp(join(tmpdir(), 'tsftp-'))), user };
}

/** ตั้ง mtime ของไฟล์บนเซิร์ฟเวอร์ตรงๆ (ใช้จำลองการแก้ในวินาทีเดียวกัน) */
export async function setMtime(p: Protocol, absPath: string, mtimeMs: number) {
  if (p === 'ftp') {
    const c = new Client();
    try {
      await c.access({ host: ftpOpts.host, port: ftpOpts.port, user: ftpOpts.username, password: ftpOpts.password, secure: true, secureOptions: { rejectUnauthorized: false } });
      await c.send(`MFMT ${new Date(mtimeMs).toISOString().replace(/\D/g, '').slice(0, 14)} ${absPath}`);
    } finally {
      c.close();
    }
    return;
  }
  const c = new SftpClient();
  const sftp = await c.connect(opts);
  try {
    await new Promise<void>((res, rej) => sftp.utimes(absPath, mtimeMs / 1000, mtimeMs / 1000, e => (e ? rej(e) : res())));
  } finally {
    await c.end();
  }
}
