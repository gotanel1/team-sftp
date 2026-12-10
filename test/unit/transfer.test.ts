import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import { sha1 } from '../../src/conflict';
import type { Remote } from '../../src/remote';
import { type Ctx, saveLocal } from '../../src/transfer';

const ctx = async (): Promise<Ctx> => ({ remote: {} as Remote, bases: new BaseStore(await mkdtemp(join(tmpdir(), 'tr-'))), user: 'A' });
const remote = { stat: { mtime: 1000, size: 3 }, data: Buffer.from('new') };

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
