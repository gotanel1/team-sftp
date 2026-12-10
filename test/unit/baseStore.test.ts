import { describe, it, expect } from 'vitest';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import { sha1 } from '../../src/conflict';

describe('BaseStore', () => {
  it('ยังไม่มี → undefined', async () => {
    const s = new BaseStore(join(await mkdtemp(join(tmpdir(), 'bs-')), 'x'));
    expect(await s.get('a.txt')).toBeUndefined();
    expect(await s.content('a.txt')).toBeUndefined();
  });
  it('set แล้ว get ได้ทั้ง stat, hash และเนื้อหา', async () => {
    const s = new BaseStore(await mkdtemp(join(tmpdir(), 'bs-')));
    await s.set('src/a.txt', { mtime: 1, size: 3 }, Buffer.from('abc'));
    expect(await s.get('src/a.txt')).toEqual({ mtime: 1, size: 3, hash: sha1(Buffer.from('abc')) });
    expect((await s.content('src/a.txt'))?.toString()).toBe('abc');
  });
  it('delete', async () => {
    const s = new BaseStore(await mkdtemp(join(tmpdir(), 'bs-')));
    await s.set('a', { mtime: 1, size: 1 }, Buffer.from('a'));
    await s.delete('a');
    expect(await s.get('a')).toBeUndefined();
  });
  it('json เสีย → undefined (กลายเป็น noBase ซึ่งเป็น conflict)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bs-'));
    const s = new BaseStore(dir);
    await s.set('a', { mtime: 1, size: 1 }, Buffer.from('a'));
    const json = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(json).toHaveLength(1);
    await writeFile(join(dir, json[0]), '{"mtime":1,');
    expect(await s.get('a')).toBeUndefined();
  });
});
