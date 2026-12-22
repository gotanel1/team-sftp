import { describe, it, expect } from 'vitest';
import { tryUpload, forceUpload, fetchRemote, commit, RaceError } from '../../src/transfer';
import { readMeta } from '../../src/meta';
import { sha1 } from '../../src/conflict';
import type { Ctx } from '../../src/transfer';
import { enabled, makeUser, newRoot, protocols, setMtime } from './helpers';

const buf = (s: string) => Buffer.from(s);

/** จำลองว่า user ดาวน์โหลดไฟล์ลงเครื่องสำเร็จ: base = ของบนเซิร์ฟเวอร์ */
async function pull(ctx: Ctx, rel: string) {
  const f = await fetchRemote(ctx, rel);
  await ctx.bases.set(rel, f.stat, f.data);
}

describe.skipIf(!enabled).each(protocols)('transfer (%s)', p => {
  it('ไฟล์ใหม่ → อัปโหลด และเขียน meta ชื่อคนอัปโหลด', async () => {
    const A = await makeUser(p, newRoot(), 'A');
    expect(await tryUpload(A, 'x.txt', buf('one'))).toEqual({ kind: 'uploaded' });
    expect((await readMeta(A.remote, 'x.txt'))?.user).toBe('A');
    expect(await A.bases.get('x.txt')).toBeDefined();
  });

  it('B แก้ไปก่อน → A อัปโหลดแล้วเจอ conflict พร้อมชื่อ B', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    await pull(B, 'x.txt');
    expect((await tryUpload(B, 'x.txt', buf('two by B'))).kind).toBe('uploaded');
    const r = await tryUpload(A, 'x.txt', buf('three by A'));
    expect(r).toMatchObject({ kind: 'conflict', decision: { reason: 'changed', user: 'B' } });
    if (r.kind === 'conflict') expect(r.remoteContent?.toString()).toBe('two by B');
  });

  it('B แก้ในวินาทีเดียวกัน ขนาดเท่าเดิม → ยังจับได้จาก meta', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('aaaa'));
    const seen = (await A.bases.get('x.txt'))!;
    await pull(B, 'x.txt');
    await tryUpload(B, 'x.txt', buf('bbbb'));
    // บังคับ mtime ให้เท่าของ A: รอให้ลงวินาทีเดียวกันเองไม่แน่นอน และย้อนเวลาด้วยการอัปโหลดซ้ำไม่ได้
    await setMtime(p, B.remote.abs('x.txt'), seen.mtime);
    expect(await A.remote.stat('x.txt')).toEqual({ mtime: seen.mtime, size: seen.size });
    expect((await tryUpload(A, 'x.txt', buf('cccc'))).kind).toBe('conflict');
  });

  it('ไม่มี base แต่ไฟล์บนเซิร์ฟเวอร์ต่างกัน → conflict noBase', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    expect(await tryUpload(B, 'x.txt', buf('mine'))).toMatchObject({ kind: 'conflict', decision: { reason: 'noBase' } });
  });

  it('ไม่มี base แต่เนื้อหาเท่ากัน → ใช้ของบนเซิร์ฟเวอร์เป็น base ไม่อัปโหลดซ้ำและไม่แก้ meta', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('same'));
    const old = 1_600_000_000_000; // ย้อน mtime ไปไกลๆ: ถ้ามีการอัปโหลดซ้ำ mtime จะเปลี่ยนแน่นอน
    await setMtime(p, A.remote.abs('x.txt'), old);
    const before = (await A.remote.stat('x.txt'))!;
    expect(await tryUpload(B, 'x.txt', buf('same'))).toEqual({ kind: 'uploaded' });
    expect(await B.remote.stat('x.txt')).toEqual(before);
    expect((await readMeta(B.remote, 'x.txt'))?.user).toBe('A');
    expect(await B.bases.get('x.txt')).toEqual({ ...before, hash: sha1(buf('same')) });
  });

  it('ไฟล์ถูกลบบนเซิร์ฟเวอร์ → conflict deleted', async () => {
    const A = await makeUser(p, newRoot(), 'A');
    await tryUpload(A, 'x.txt', buf('one'));
    await A.remote.delete('x.txt');
    expect(await tryUpload(A, 'x.txt', buf('two'))).toMatchObject({ kind: 'conflict', decision: { reason: 'deleted' } });
  });

  it('ไฟล์เปลี่ยนระหว่างอัปโหลด → RaceError และไฟล์ของ B ไม่ถูกทับ', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    const seen = await A.remote.stat('x.txt');
    await pull(B, 'x.txt');
    await tryUpload(B, 'x.txt', buf('B changed it'));
    await expect(commit(A, 'x.txt', buf('A'), seen)).rejects.toBeInstanceOf(RaceError);
    expect((await A.remote.get('x.txt')).toString()).toBe('B changed it');
  });

  it('ชน RaceError แล้วตรวจใหม่เจอ conflict → base และ meta ไม่เปลี่ยน', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    await pull(B, 'x.txt');
    const baseBefore = await A.bases.get('x.txt');
    const put = A.remote.putAtomic.bind(A.remote);
    A.remote.putAtomic = (rel, data, beforeRename) => put(rel, data, async () => {
      await tryUpload(B, rel, buf('B changed it')); // B อัปโหลดแทรกตอน A กำลังจะ rename
      await beforeRename();
    });
    const r = await tryUpload(A, 'x.txt', buf('A edit'));
    expect(r).toMatchObject({ kind: 'conflict', decision: { reason: 'changed', user: 'B' } });
    expect(await A.bases.get('x.txt')).toEqual(baseBefore);
    expect(await readMeta(A.remote, 'x.txt')).toMatchObject({ user: 'B', hash: sha1(buf('B changed it')) });
    expect((await A.remote.get('x.txt')).toString()).toBe('B changed it');
  });

  it('ชน RaceError ทุกครั้ง → เลิกหลังลอง 3 ครั้ง', async () => {
    const A = await makeUser(p, newRoot(), 'A');
    let puts = 0;
    const put = A.remote.putAtomic.bind(A.remote);
    A.remote.putAtomic = (rel, data) => put(rel, data, async () => { puts++; throw new RaceError('x'); });
    await expect(tryUpload(A, 'x.txt', buf('a'))).rejects.toThrow('x.txt ถูกเปลี่ยนบนเซิร์ฟเวอร์ตลอดเวลา');
    expect(puts).toBe(3);
  });

  it('forceUpload เขียนทับของที่เห็นได้ แต่ถ้ามีคนแก้หลังจากนั้น → RaceError และงานใหม่ไม่ถูกทับ', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    const seen = await fetchRemote(B, 'x.txt');
    expect((await forceUpload(B, 'x.txt', buf('forced'), seen)).kind).toBe('uploaded');
    expect((await A.remote.get('x.txt')).toString()).toBe('forced');
    await expect(forceUpload(A, 'x.txt', buf('again'), seen)).rejects.toBeInstanceOf(RaceError);
    expect((await A.remote.get('x.txt')).toString()).toBe('forced');
  });

  it('ไฟล์ใหญ่หลายก้อนและไฟล์ว่าง → ส่งและรับได้ครบทุก byte', async () => {
    const A = await makeUser(p, newRoot(), 'A');
    const big = Buffer.alloc(3_000_000, 'team-sftp\n');
    for (const [rel, data] of [['big.bin', big], ['empty.txt', Buffer.alloc(0)]] as const) {
      expect((await tryUpload(A, rel, data)).kind).toBe('uploaded');
      const f = await fetchRemote(A, rel);
      expect(f.stat.size).toBe(data.length);
      expect(f.data.equals(data)).toBe(true);
    }
  });

  it('fetchRemote ไม่แตะ base จนกว่าคนเรียกจะ set เอง', async () => {
    const root = newRoot();
    const A = await makeUser(p, root, 'A'), B = await makeUser(p, root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    const f = await fetchRemote(B, 'x.txt');
    expect(f.data.toString()).toBe('one');
    expect(f.stat).toEqual(await A.remote.stat('x.txt'));
    expect(await B.bases.get('x.txt')).toBeUndefined();
    await B.bases.set('x.txt', f.stat, f.data);
    expect(await B.bases.get('x.txt')).toEqual({ ...f.stat, hash: sha1(f.data) });
    expect((await B.bases.content('x.txt'))?.toString()).toBe('one');
  });
});
