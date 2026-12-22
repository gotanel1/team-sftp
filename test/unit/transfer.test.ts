import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import { sha1 } from '../../src/conflict';
import { writeMeta } from '../../src/meta';
import type { Remote, RemoteFs } from '../../src/remote';
import { type Ctx, RaceError, VERIFY_MAX_BYTES, fetchRemote, forceUpload, saveLocal, tryUpload } from '../../src/transfer';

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

  it('ได้มาไม่ครบ (250 จาก 500 ไบต์) → ปฏิเสธ', async () => {
    const c = await ctx();
    c.remote = { stat: vi.fn(async () => ({ mtime: 1000, size: 500 })), get: vi.fn(async () => Buffer.alloc(250)) } as unknown as Remote;
    await expect(fetchRemote(c, 'index.php')).rejects.toThrow(/ไม่สมบูรณ์.*500.*250 ไบต์/);
  });

  it('ไฟล์ที่โตขึ้นระหว่างอ่าน (เช่น log) → รับได้ ไม่นับว่าขาด', async () => {
    const c = await ctx();
    const stat = vi.fn().mockResolvedValueOnce({ mtime: 1000, size: 500 }).mockResolvedValueOnce({ mtime: 3000, size: 520 });
    c.remote = { stat, get: vi.fn(async () => Buffer.alloc(510)) } as unknown as Remote;
    expect((await fetchRemote(c, 'app.log')).data).toHaveLength(510);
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


/** เซิร์ฟเวอร์ในหน่วยความจำ: mtime ละเอียดแค่วินาทีเหมือน SFTP/FTP จริง */
function memRemote(files: Record<string, { data: string; mtime: number; size?: number }>) {
  const store = new Map(Object.entries(files).map(([k, v]) => [k, { data: Buffer.from(v.data), mtime: v.mtime, size: v.size }]));
  const missing = () => Object.assign(new Error('No such file'), { code: 2 });
  const remote = {
    stat: vi.fn(async (rel: string) => { const f = store.get(rel); return f && { mtime: f.mtime, size: f.size ?? f.data.length }; }),
    get: vi.fn(async (rel: string) => { const f = store.get(rel); if (!f) throw missing(); return Buffer.from(f.data); }),
    putAtomic: vi.fn(async (rel: string, data: Buffer, before: () => Promise<void>) => {
      await before();
      store.set(rel, { data: Buffer.from(data), mtime: 2000, size: undefined });
      return { mtime: 2000, size: data.length };
    }),
    writeFile: vi.fn(async (rel: string, data: Buffer) => { store.set(rel, { data: Buffer.from(data), mtime: 2000, size: undefined }); }),
    delete: vi.fn(async (rel: string) => { store.delete(rel); }),
    list: vi.fn(async () => []),
    end: vi.fn(async () => {}),
  };
  return { remote, store, content: (rel: string) => store.get(rel)?.data.toString() };
}

describe('tryUpload: same-second edits (SFTP/FTP mtime is whole seconds)', () => {
  it('someone saved a same-size file in the same second without meta → conflict, their work is kept', async () => {
    const c = await ctx();
    await c.bases.set('a.php', { mtime: 1000, size: 5 }, Buffer.from('hello'));
    // FileZilla แก้เป็น HELLO: ขนาดเท่าเดิม วินาทีเดียวกัน ไม่มี meta → stat ดูเหมือนไม่เปลี่ยน
    const m = memRemote({ 'a.php': { data: 'HELLO', mtime: 1000 } });
    c.remote = m.remote as unknown as Remote;
    const r = await tryUpload(c, 'a.php', Buffer.from('mine!'));
    expect(r).toMatchObject({ kind: 'conflict', decision: { reason: 'changed' } });
    expect((r as any).remoteContent?.toString()).toBe('HELLO');
    expect(m.content('a.php')).toBe('HELLO');
  });

  it('nothing changed → uploads, reading the file once to confirm before rename', async () => {
    const c = await ctx();
    await c.bases.set('a.php', { mtime: 1000, size: 5 }, Buffer.from('hello'));
    const m = memRemote({ 'a.php': { data: 'hello', mtime: 1000 } });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'a.php', Buffer.from('mine!'))).toEqual({ kind: 'uploaded' });
    expect(m.content('a.php')).toBe('mine!');
    expect(m.remote.get.mock.calls.filter(([rel]) => rel === 'a.php')).toHaveLength(1);
  });

  it('file deleted right before rename → treated as a race, then reported as deleted', async () => {
    const c = await ctx();
    await c.bases.set('a.php', { mtime: 1000, size: 5 }, Buffer.from('hello'));
    const m = memRemote({ 'a.php': { data: 'hello', mtime: 1000 } });
    const realGet = m.remote.get.getMockImplementation()!;
    // ลบตอนที่ commit อ่านเนื้อหามาเทียบ (หลัง stat ใน beforeRename ผ่านแล้ว)
    m.remote.putAtomic.mockImplementationOnce(async (rel: string, data: Buffer, before: () => Promise<void>) => {
      m.remote.get.mockImplementation(async (r: string) => { if (r === 'a.php') m.store.delete('a.php'); return realGet(r); });
      await before();
      throw new Error('unreachable: before() must reject');
    });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'a.php', Buffer.from('mine!'))).toMatchObject({ kind: 'conflict', decision: { reason: 'deleted' } });
  });

  it('files over the size limit keep the stat-only check (no extra download)', async () => {
    const c = await ctx();
    const big = VERIFY_MAX_BYTES + 1;
    await c.bases.set('big.zip', { mtime: 1000, size: big }, Buffer.from('zip'));
    const m = memRemote({ 'big.zip': { data: 'zip', mtime: 1000, size: big } });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'big.zip', Buffer.from('new'))).toEqual({ kind: 'uploaded' });
    expect(m.remote.get.mock.calls.filter(([rel]) => rel === 'big.zip')).toHaveLength(0);
  });

  it('forceUpload replaces what the user saw, but never a newer version (even same size, same second)', async () => {
    const c = await ctx();
    const m = memRemote({ 'a.php': { data: 'HELLO', mtime: 1000 } });
    c.remote = m.remote as unknown as Remote;
    const seen = await fetchRemote(c, 'a.php');
    m.store.set('a.php', { data: Buffer.from('NEWER'), mtime: 1000, size: undefined });
    await expect(forceUpload(c, 'a.php', Buffer.from('mine!'), seen)).rejects.toBeInstanceOf(RaceError);
    expect(m.content('a.php')).toBe('NEWER');
    expect(await forceUpload(c, 'a.php', Buffer.from('mine!'), await fetchRemote(c, 'a.php'))).toEqual({ kind: 'uploaded' });
    expect(m.content('a.php')).toBe('mine!');
  });

  it('forceUpload of a deleted file (seen = undefined) stops if someone recreated it', async () => {
    const c = await ctx();
    const m = memRemote({ 'a.php': { data: 'recreated', mtime: 1000 } });
    c.remote = m.remote as unknown as Remote;
    await expect(forceUpload(c, 'a.php', Buffer.from('mine!'), undefined)).rejects.toBeInstanceOf(RaceError);
    expect(m.content('a.php')).toBe('recreated');
  });
});

describe('tryUpload: file already identical on the server', () => {
  const metaOf = (m: ReturnType<typeof memRemote>) => JSON.parse(m.content('.sftp-meta/a.php.json')!);

  it('unchanged since last sync → no upload, and the real author stays in meta', async () => {
    const c = await ctx();
    const data = Buffer.from('hello');
    await c.bases.set('a.php', { mtime: 1000, size: 5 }, data);
    const m = memRemote({ 'a.php': { data: 'hello', mtime: 1000 }, '.sftp-meta/a.php.json': { data: JSON.stringify({ hash: sha1(data), user: 'Somchai', time: 1 }), mtime: 1000 } });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'a.php', data)).toEqual({ kind: 'uploaded' });
    expect(m.remote.putAtomic).not.toHaveBeenCalled();
    expect(metaOf(m).user).toBe('Somchai');
  });

  it('a teammate already uploaded the same content → adopts it as the new base without uploading', async () => {
    const c = await ctx();
    await c.bases.set('a.php', { mtime: 1000, size: 3 }, Buffer.from('old'));
    const m = memRemote({ 'a.php': { data: 'hello', mtime: 5000 } });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'a.php', Buffer.from('hello'))).toEqual({ kind: 'uploaded' });
    expect(m.remote.putAtomic).not.toHaveBeenCalled();
    expect(await c.bases.get('a.php')).toEqual({ mtime: 5000, size: 5, hash: sha1(Buffer.from('hello')) });
  });

  it('rename succeeded but its reply was lost → the retry still records us as the author', async () => {
    const c = await ctx();
    await c.bases.set('a.php', { mtime: 1000, size: 3 }, Buffer.from('old'));
    const m = memRemote({ 'a.php': { data: 'old', mtime: 1000 } });
    const realPut = m.remote.putAtomic.getMockImplementation()!;
    m.remote.putAtomic.mockImplementationOnce(async (rel: string, data: Buffer, before: () => Promise<void>) => {
      await realPut(rel, data, before); // ขึ้นไปแล้ว แต่สายหลุดก่อนได้คำตอบ: Remote ส่งใหม่แล้วเจอไฟล์เปลี่ยน
      return realPut(rel, data, before);
    });
    c.remote = m.remote as unknown as Remote;
    expect(await tryUpload(c, 'a.php', Buffer.from('hello'))).toEqual({ kind: 'uploaded' });
    expect(metaOf(m)).toMatchObject({ user: 'A', hash: sha1(Buffer.from('hello')) });
  });
});
