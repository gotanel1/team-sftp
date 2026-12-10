import { describe, it, expect, afterAll } from 'vitest';
import { Remote } from '../../src/remote';
import { metaRel, readMeta, writeMeta } from '../../src/meta';
import { enabled, opts, newRoot } from './helpers';

describe.skipIf(!enabled)('Remote', () => {
  const r = new Remote(opts, newRoot());
  afterAll(() => r.end());

  it('stat ไฟล์ที่ไม่มี → undefined', async () => {
    expect(await r.stat('nope.txt')).toBeUndefined();
  });
  it('putAtomic สร้างโฟลเดอร์ให้ แล้ว get/stat ได้', async () => {
    const s = await r.putAtomic('a/b.txt', Buffer.from('hello'), async () => {});
    expect(s.size).toBe(5);
    expect((await r.get('a/b.txt')).toString()).toBe('hello');
    expect(await r.stat('a/b.txt')).toEqual(s);
  });
  it('putAtomic ล้มก่อน rename → ไฟล์เดิมไม่เปลี่ยน และไม่มี .tmp ค้าง', async () => {
    await r.putAtomic('c.txt', Buffer.from('old'), async () => {});
    await expect(r.putAtomic('c.txt', Buffer.from('new'), async () => { throw new Error('stop'); })).rejects.toThrow('stop');
    expect((await r.get('c.txt')).toString()).toBe('old');
    expect((await r.list('')).filter(e => e.rel.endsWith('.sftp-tmp'))).toEqual([]);
  });
  it('list บอกไฟล์และโฟลเดอร์', async () => {
    const names = (await r.list('')).map(e => `${e.rel}:${e.isDir}`);
    expect(names).toEqual(expect.arrayContaining(['a:true', 'c.txt:false']));
  });
  it('meta อ่าน/เขียนได้', async () => {
    expect(await readMeta(r, 'c.txt')).toBeUndefined();
    await writeMeta(r, 'c.txt', { hash: 'h', user: 'สมชาย', time: 1 });
    expect(await readMeta(r, 'c.txt')).toEqual({ hash: 'h', user: 'สมชาย', time: 1 });
  });
  it('meta รูปร่างผิด → undefined (meta มาจากเซิร์ฟเวอร์ เชื่อไม่ได้)', async () => {
    await r.writeFile(metaRel('c.txt'), Buffer.from('{"hash":"h","user":{},"time":"x"}'));
    expect(await readMeta(r, 'c.txt')).toBeUndefined();
  });
  it('รหัสผ่านผิด → error ทันที ไม่ retry', async () => {
    const bad = new Remote({ ...opts, password: 'wrong' }, '/upload');
    await expect(bad.stat('x')).rejects.toThrow(/authentication/i);
  });
});
