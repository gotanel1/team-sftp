import { describe, it, expect } from 'vitest';
import { tryUpload, forceUpload, download, commit, RaceError } from '../../src/transfer';
import { readMeta } from '../../src/meta';
import { enabled, makeUser, newRoot } from './helpers';

const buf = (s: string) => Buffer.from(s);

describe.skipIf(!enabled)('transfer', () => {
  it('ไฟล์ใหม่ → อัปโหลด และเขียน meta ชื่อคนอัปโหลด', async () => {
    const A = await makeUser(newRoot(), 'A');
    expect(await tryUpload(A, 'x.txt', buf('one'))).toEqual({ kind: 'uploaded' });
    expect((await readMeta(A.remote, 'x.txt'))?.user).toBe('A');
    expect(await A.bases.get('x.txt')).toBeDefined();
  });

  it('B แก้ไปก่อน → A อัปโหลดแล้วเจอ conflict พร้อมชื่อ B', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    await download(B, 'x.txt');
    expect((await tryUpload(B, 'x.txt', buf('two by B'))).kind).toBe('uploaded');
    const r = await tryUpload(A, 'x.txt', buf('three by A'));
    expect(r).toMatchObject({ kind: 'conflict', decision: { reason: 'changed', user: 'B' } });
    if (r.kind === 'conflict') expect(r.remoteContent?.toString()).toBe('two by B');
  });

  it('B แก้ในวินาทีเดียวกัน ขนาดเท่าเดิม → ยังจับได้จาก meta', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('aaaa'));
    await download(B, 'x.txt');
    await tryUpload(B, 'x.txt', buf('bbbb'));
    expect((await tryUpload(A, 'x.txt', buf('cccc'))).kind).toBe('conflict');
  });

  it('ไม่มี base แต่ไฟล์บนเซิร์ฟเวอร์ต่างกัน → conflict noBase', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    expect(await tryUpload(B, 'x.txt', buf('mine'))).toMatchObject({ kind: 'conflict', decision: { reason: 'noBase' } });
  });

  it('ไม่มี base แต่เนื้อหาเท่ากัน → อัปโหลดได้', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('same'));
    expect((await tryUpload(B, 'x.txt', buf('same'))).kind).toBe('uploaded');
  });

  it('ไฟล์ถูกลบบนเซิร์ฟเวอร์ → conflict deleted', async () => {
    const A = await makeUser(newRoot(), 'A');
    await tryUpload(A, 'x.txt', buf('one'));
    await A.remote.delete('x.txt');
    expect(await tryUpload(A, 'x.txt', buf('two'))).toMatchObject({ kind: 'conflict', decision: { reason: 'deleted' } });
  });

  it('ไฟล์เปลี่ยนระหว่างอัปโหลด → RaceError และไฟล์ของ B ไม่ถูกทับ', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    const seen = await A.remote.stat('x.txt');
    await download(B, 'x.txt');
    await tryUpload(B, 'x.txt', buf('B changed it'));
    await expect(commit(A, 'x.txt', buf('A'), seen)).rejects.toBeInstanceOf(RaceError);
    expect((await A.remote.get('x.txt')).toString()).toBe('B changed it');
  });

  it('forceUpload เขียนทับได้', async () => {
    const root = newRoot();
    const A = await makeUser(root, 'A'), B = await makeUser(root, 'B');
    await tryUpload(A, 'x.txt', buf('one'));
    expect((await forceUpload(B, 'x.txt', buf('forced'))).kind).toBe('uploaded');
    expect((await A.remote.get('x.txt')).toString()).toBe('forced');
  });
});
