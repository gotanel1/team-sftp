import { afterEach, describe, it, expect } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import { sha1 } from '../../src/conflict';

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'bs-'));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('BaseStore', () => {
  it('ยังไม่มี → undefined', async () => {
    const s = new BaseStore(join(await tempDir(), 'x'));
    expect(await s.get('a.txt')).toBeUndefined();
    expect(await s.content('a.txt')).toBeUndefined();
  });

  it('set แล้ว get ได้ทั้ง stat, hash และเนื้อหา โดยไม่ทิ้งไฟล์ .tmp ค้าง', async () => {
    const dir = await tempDir();
    const s = new BaseStore(dir);
    await s.set('src/a.txt', { mtime: 1, size: 3 }, Buffer.from('abc'));
    expect(await s.get('src/a.txt')).toEqual({ mtime: 1, size: 3, hash: sha1(Buffer.from('abc')) });
    expect((await s.content('src/a.txt'))?.toString()).toBe('abc');
    await s.set('src/a.txt', { mtime: 2, size: 4 }, Buffer.from('wxyz'));
    expect(await s.get('src/a.txt')).toEqual({ mtime: 2, size: 4, hash: sha1(Buffer.from('wxyz')) });
    expect((await s.content('src/a.txt'))?.toString()).toBe('wxyz');
    const files = await readdir(dir);
    expect(files.some(f => f.endsWith('.tmp'))).toBe(false);
    expect(files).toHaveLength(2);
  });

  it('delete', async () => {
    const s = new BaseStore(await tempDir());
    await s.set('a', { mtime: 1, size: 1 }, Buffer.from('a'));
    await s.delete('a');
    expect(await s.get('a')).toBeUndefined();
    expect(await s.content('a')).toBeUndefined();
  });

  it('json เสีย → get และ content คืน undefined (กลายเป็น noBase ซึ่งเป็น conflict)', async () => {
    const dir = await tempDir();
    const s = new BaseStore(dir);
    await s.set('a', { mtime: 1, size: 1 }, Buffer.from('a'));
    const json = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(json).toHaveLength(1);
    await writeFile(join(dir, json[0]), '{"mtime":1,');
    expect(await s.get('a')).toBeUndefined();
    expect(await s.content('a')).toBeUndefined();
  });

  it('เนื้อหา .bin ไม่ตรงกับ hash ใน .json (ล่มกลางทาง) → content คืน undefined กัน 3-way merge เพี้ยน', async () => {
    const dir = await tempDir();
    const s = new BaseStore(dir);
    await s.set('a', { mtime: 1, size: 3 }, Buffer.from('old'));
    const bin = (await readdir(dir)).filter(f => f.endsWith('.bin'));
    expect(bin).toHaveLength(1);
    await writeFile(join(dir, bin[0]), Buffer.from('half-written-new'));
    expect(await s.get('a')).toEqual({ mtime: 1, size: 3, hash: sha1(Buffer.from('old')) });
    expect(await s.content('a')).toBeUndefined();
  });
});
