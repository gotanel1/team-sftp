import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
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
});
