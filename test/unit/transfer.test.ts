import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import { sha1 } from '../../src/conflict';
import { writeMeta } from '../../src/meta';
import type { Remote, RemoteFs } from '../../src/remote';
import { type Ctx, fetchRemote, saveLocal } from '../../src/transfer';

const dirs: string[] = [];
const ctx = async (): Promise<Ctx> => {
  const dir = await mkdtemp(join(tmpdir(), 'tr-'));
  dirs.push(dir);
  return { remote: {} as Remote, bases: new BaseStore(dir), user: 'A' };
};
const remote = { stat: { mtime: 1000, size: 3 }, data: Buffer.from('new') };

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('saveLocal', () => {
  it('เขียนไฟล์ในเครื่องไม่สำเร็จ → base ไม่ขยับ', async () => {
    const c = await ctx();
    await c.bases.set('a.txt', { mtime: 1, size: 3 }, Buffer.from('old'));
    const before = await c.bases.get('a.txt');
    await expect(saveLocal(c, 'a.txt', remote, async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
    expect(await c.bases.get('a.txt')).toEqual(before);
  });

  it('เขียนสำเร็จ → base = ของบนเซิร์ฟเวอร์ และ set หลังเขียนเสร็จ', async () => {
    const c = await ctx();
    let baseDuringWrite: unknown = 'not called';
    await saveLocal(c, 'a.txt', remote, async () => { baseDuringWrite = await c.bases.get('a.txt'); });
    expect(baseDuringWrite).toBeUndefined();
    expect(await c.bases.get('a.txt')).toEqual({ ...remote.stat, hash: sha1(remote.data) });
  });
});

describe('fetchRemote', () => {
  it('ปฏิเสธไฟล์ว่าง 0 ไบต์เมื่อ stat บนเซิร์ฟเวอร์ยังมีขนาด > 0 (กันดาวน์โหลดขาดแล้วทับไฟล์หาย)', async () => {
    const c = await ctx();
    c.remote = {
      stat: vi.fn(async () => ({ mtime: 1000, size: 500 })),
      get: vi.fn(async () => Buffer.alloc(0)),
    } as unknown as Remote;
    await expect(fetchRemote(c, 'index.php')).rejects.toThrow(/ไม่สมบูรณ์.*500.*0 ไบต์/);
  });

  it('ยอมรับไฟล์ 0 ไบต์ถ้า re-stat ยืนยันว่าไฟล์บนเซิร์ฟเวอร์ว่างจริง', async () => {
    const c = await ctx();
    const stat = vi.fn()
      .mockResolvedValueOnce({ mtime: 1000, size: 500 })
      .mockResolvedValueOnce({ mtime: 2000, size: 0 });
    c.remote = { stat, get: vi.fn(async () => Buffer.alloc(0)) } as unknown as Remote;
    expect(await fetchRemote(c, 'empty.php')).toEqual({ stat: { mtime: 2000, size: 0 }, data: Buffer.alloc(0) });
  });
});

describe('writeMeta', () => {
  const expectedHtaccess =
    '<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\n  Order deny,allow\n  Deny from all\n</IfModule>\n';

  it('เขียน .sftp-meta/.htaccess ครั้งเดียวต่อ RemoteFs instance พร้อมกฎ deny ของ Apache 2.4 และ 2.2', async () => {
    const r1 = { writeFile: vi.fn(async () => {}) } as unknown as RemoteFs;
    const r2 = { writeFile: vi.fn(async () => {}) } as unknown as RemoteFs;

    await writeMeta(r1, 'a.php', { hash: 'h1', user: 'A', time: 1 });
    await writeMeta(r1, 'b.php', { hash: 'h2', user: 'A', time: 2 });
    await writeMeta(r2, 'c.php', { hash: 'h3', user: 'B', time: 3 });

    const calls1 = vi.mocked(r1.writeFile).mock.calls;
    expect(calls1.map(c => c[0])).toEqual(['.sftp-meta/.htaccess', '.sftp-meta/a.php.json', '.sftp-meta/b.php.json']);
    expect(calls1[0][1].toString('utf8')).toBe(expectedHtaccess);
    expect(JSON.parse(calls1[1][1].toString('utf8'))).toEqual({ hash: 'h1', user: 'A', time: 1 });

    const calls2 = vi.mocked(r2.writeFile).mock.calls;
    expect(calls2.map(c => c[0])).toEqual(['.sftp-meta/.htaccess', '.sftp-meta/c.php.json']);
  });

  it('เขียน .htaccess ไม่สำเร็จ → ข้ามไปอย่างเงียบๆ และยังเขียนไฟล์ meta ได้', async () => {
    const r = {
      writeFile: vi.fn(async (rel: string) => {
        if (rel === '.sftp-meta/.htaccess') throw new Error('550 Forbidden filename');
      }),
    } as unknown as RemoteFs;

    await expect(writeMeta(r, 'index.php', { hash: 'h1', user: 'A', time: 1 })).resolves.toBeUndefined();
    expect(vi.mocked(r.writeFile).mock.calls.map(c => c[0])).toEqual(['.sftp-meta/.htaccess', '.sftp-meta/index.php.json']);
  });
});
