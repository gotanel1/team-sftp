import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlan, makeIgnore } from '../../src/sync';
import { tryUpload } from '../../src/transfer';
import { enabled, makeUser, newRoot, protocols } from './helpers';

describe.skipIf(!enabled).each(protocols)('buildPlan (%s)', p => {
  it('แยกไฟล์ที่ต้อง upload / download', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'from-a.txt', Buffer.from('a'));
    const dir = await mkdtemp(join(tmpdir(), 'plan-'));
    await writeFile(join(dir, 'from-b.txt'), 'b');
    const plan = await buildPlan(B, dir, makeIgnore([]));
    expect(plan.download).toEqual(['from-a.txt']);
    expect(plan.upload).toEqual(['from-b.txt']);
  });
  it('อัปโหลดแล้วไฟล์ในเครื่องยังเหมือนเดิม → skip (stat ตอนอัปโหลดกับเวลาใน list ต้องตรงกัน ไม่งั้นดาวน์โหลดซ้ำทุกรอบ)', async () => {
    const A = await makeUser(p, newRoot(), 'A');
    const dir = await mkdtemp(join(tmpdir(), 'plan-'));
    await writeFile(join(dir, 'same.txt'), 'same');
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'sub', 'deep.txt'), 'deep');
    expect((await tryUpload(A, 'same.txt', Buffer.from('same'))).kind).toBe('uploaded');
    expect((await tryUpload(A, 'sub/deep.txt', Buffer.from('deep'))).kind).toBe('uploaded');
    const plan = await buildPlan(A, dir, makeIgnore([]));
    expect(plan.skip.sort()).toEqual(['same.txt', 'sub/deep.txt']);
    expect([...plan.upload, ...plan.download, ...plan.conflict]).toEqual([]);
  });
});
