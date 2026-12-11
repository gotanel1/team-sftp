import { afterEach, describe, it, expect } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackupStore } from '../../src/backupStore';
import { sha1 } from '../../src/conflict';

const dirs: string[] = [];
const tempDir = async () => {
  const d = await mkdtemp(join(tmpdir(), 'team-sftp-bak-'));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('BackupStore', () => {
  it('ยังไม่มีไฟล์สำรอง → list ว่าง, read คืน undefined, listFiles ว่าง', async () => {
    const store = new BackupStore(join(await tempDir(), 'missing'));
    expect(await store.list('src/a.ts')).toEqual([]);
    expect(await store.read('src/a.ts', 'nonexistent')).toBeUndefined();
    expect(await store.listFiles()).toEqual([]);
  });

  it('save / list / read คืนเวอร์ชันล่าสุดก่อนและไม่ทิ้งไฟล์ .tmp ค้าง', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir);

    const e1 = await store.save('src/a.ts', Buffer.from('v1'), { reason: 'upload', time: 1000 });
    const e2 = await store.save('src/a.ts', Buffer.from('v2-longer'), { reason: 'overwrite', user: 'Bob', time: 2000 });

    expect(e1).toMatchObject({ rel: 'src/a.ts', time: 1000, size: 2, hash: sha1(Buffer.from('v1')), reason: 'upload' });
    expect(e2).toMatchObject({ rel: 'src/a.ts', time: 2000, size: 9, hash: sha1(Buffer.from('v2-longer')), reason: 'overwrite', user: 'Bob' });
    expect(e1.id).not.toBe(e2.id);

    const list = await store.list('src/a.ts');
    expect(list).toEqual([e2, e1]);

    expect((await store.read('src/a.ts', e1.id))?.toString()).toBe('v1');
    expect((await store.read('src/a.ts', e2.id))?.toString()).toBe('v2-longer');

    const bucket = join(dir, sha1(Buffer.from('src/a.ts')));
    const files = await readdir(bucket);
    expect(files.some(f => f.endsWith('.tmp'))).toBe(false);
    expect(files.filter(f => f.endsWith('.bin'))).toHaveLength(2);
  });

  it('dedup: save เนื้อหาเหมือนเวอร์ชันล่าสุดติดกันไม่สร้าง .bin ซ้ำ แต่ถ้าเปลี่ยนแล้วกลับมาเหมือนเดิมจะบันทึกใหม่', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir);

    const e1 = await store.save('a.txt', Buffer.from('same'), { reason: 'upload', time: 100 });
    const dup = await store.save('a.txt', Buffer.from('same'), { reason: 'overwrite', user: 'Ann', time: 200 });
    expect(dup).toEqual(e1);
    expect(await store.list('a.txt')).toHaveLength(1);

    const bucket = join(dir, sha1(Buffer.from('a.txt')));
    expect((await readdir(bucket)).filter(f => f.endsWith('.bin'))).toHaveLength(1);

    // เปลี่ยนเนื้อหาแล้วกลับมาเหมือนเดิม → ไม่ซ้ำกับตัวล่าสุด ต้องบันทึกได้
    const e2 = await store.save('a.txt', Buffer.from('other'), { reason: 'upload', time: 300 });
    const e3 = await store.save('a.txt', Buffer.from('same'), { reason: 'download', time: 400 });
    expect(e3.id).not.toBe(e1.id);
    expect((await store.list('a.txt')).map(e => e.id)).toEqual([e3.id, e2.id, e1.id]);
  });

  it('prune: เกิน maxPerFile จะตัด index และลบไฟล์ .bin เก่าออกจากดิสก์', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir, 3);

    const saved = [];
    for (let i = 1; i <= 5; i++) {
      saved.push(await store.save('a.txt', Buffer.from(`v${i}`), { reason: 'upload', time: i * 100 }));
    }

    const list = await store.list('a.txt');
    expect(list.map(e => e.id)).toEqual([saved[4].id, saved[3].id, saved[2].id]);

    const bucket = join(dir, sha1(Buffer.from('a.txt')));
    const bins = (await readdir(bucket)).filter(f => f.endsWith('.bin')).sort();
    expect(bins).toEqual([saved[2].id, saved[3].id, saved[4].id].map(id => `${id}.bin`).sort());

    expect(await store.read('a.txt', saved[0].id)).toBeUndefined();
    expect(await store.read('a.txt', saved[1].id)).toBeUndefined();
    expect((await store.read('a.txt', saved[2].id))?.toString()).toBe('v3');
    expect((await store.read('a.txt', saved[4].id))?.toString()).toBe('v5');
  });

  it('read ปฏิเสธ hash ไม่ตรง, ไฟล์หาย และ id ที่มี path traversal', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir);
    const e = await store.save('a.txt', Buffer.from('good'), { reason: 'upload', time: 100 });

    expect(await store.read('a.txt', '../evil')).toBeUndefined();
    expect(await store.read('a.txt', 'a/b')).toBeUndefined();
    expect(await store.read('a.txt', 'a\\b')).toBeUndefined();
    expect(await store.read('a.txt', 'unknown-id')).toBeUndefined();

    // ทำให้ .bin เสียหาย (hash ไม่ตรง)
    const binPath = join(dir, sha1(Buffer.from('a.txt')), `${e.id}.bin`);
    await writeFile(binPath, Buffer.from('corrupted'));
    expect(await store.read('a.txt', e.id)).toBeUndefined();

    // ลบ .bin ทิ้ง
    await rm(binPath);
    expect(await store.read('a.txt', e.id)).toBeUndefined();
  });

  it('index.json เสีย → list คืน [] อย่างปลอดภัยและ save รอบถัดไปทำงานต่อได้', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir);
    await store.save('a.txt', Buffer.from('v1'), { reason: 'upload', time: 100 });

    const indexPath = join(dir, sha1(Buffer.from('a.txt')), 'index.json');
    await writeFile(indexPath, '{"broken":');
    expect(await store.list('a.txt')).toEqual([]);
    expect(await store.listFiles()).toEqual([]);

    await writeFile(indexPath, '{"not": "an array"}');
    expect(await store.list('a.txt')).toEqual([]);

    const recovered = await store.save('a.txt', Buffer.from('v2'), { reason: 'overwrite', time: 200 });
    expect(await store.list('a.txt')).toEqual([recovered]);
    expect((await store.read('a.txt', recovered.id))?.toString()).toBe('v2');
  });

  it('listFiles คืนทุกไฟล์เรียงตามเวลาล่าสุดจากใหม่ไปเก่าพร้อมจำนวนเวอร์ชัน', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir);

    const a1 = await store.save('a.txt', Buffer.from('a1'), { reason: 'upload', time: 100 });
    const b1 = await store.save('sub/b.txt', Buffer.from('b1'), { reason: 'overwrite', user: 'Bob', time: 300 });
    const c1 = await store.save('c.txt', Buffer.from('c1'), { reason: 'upload', time: 200 });
    const a2 = await store.save('a.txt', Buffer.from('a2'), { reason: 'upload', time: 500 });

    expect(a1.id).not.toBe(a2.id);
    expect(await store.listFiles()).toEqual([
      { rel: 'a.txt', latest: a2, count: 2 },
      { rel: 'sub/b.txt', latest: b1, count: 1 },
      { rel: 'c.txt', latest: c1, count: 1 },
    ]);
  });

  it('save พร้อมกันหลายครั้งบนไฟล์เดียวกันไม่ทับ index กันหาย', async () => {
    const dir = await tempDir();
    const store = new BackupStore(dir, 10);

    await Promise.all([
      store.save('a.txt', Buffer.from('v1'), { reason: 'upload', time: 100 }),
      store.save('a.txt', Buffer.from('v2'), { reason: 'upload', time: 200 }),
      store.save('a.txt', Buffer.from('v3'), { reason: 'upload', time: 300 }),
    ]);

    const list = await store.list('a.txt');
    expect(list).toHaveLength(3);
    for (const e of list) {
      expect(await store.read('a.txt', e.id)).toBeDefined();
    }
  });
});
