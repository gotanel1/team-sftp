import { describe, it, expect, afterAll } from 'vitest';
import { metaRel, readMeta, writeMeta } from '../../src/meta';
import { enabled, newRoot, newRemote, protocols, authError } from './helpers';

describe.skipIf(!enabled).each(protocols)('Remote (%s)', p => {
  const r = newRemote(p, newRoot());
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
  it('remotePath แบบ relative (ต่อจากโฟลเดอร์ตอน login) ไม่ลึกลงไปเรื่อยๆ หลังสร้างโฟลเดอร์', async () => {
    const root = newRoot();
    const relRoot = newRemote(p, root.slice(1)); // "upload/t-…": home ของ tester ทั้งสองเซิร์ฟเวอร์คือ "/"
    try {
      await relRoot.putAtomic('d/one.txt', Buffer.from('1'), async () => {});
      await relRoot.putAtomic('d/two.txt', Buffer.from('2'), async () => {});
      expect((await relRoot.list('d')).map(e => e.rel).sort()).toEqual(['d/one.txt', 'd/two.txt']);
    } finally {
      await relRoot.end();
    }
    const absRoot = newRemote(p, root);
    try {
      expect((await absRoot.get('d/two.txt')).toString()).toBe('2');
    } finally {
      await absRoot.end();
    }
  });
  it.runIf(p === 'ftp')('FTPS: data connection resume session ของ control ที่ตรวจใบรับรองแล้ว (สิ่งที่การตรวจ data connection อาศัย)', async () => {
    const f = newRemote(p, newRoot());
    try {
      await f.writeFile('x.txt', Buffer.from('x'));
      const c = (f as any).client;
      const pinned = c.prepareTransfer; // ตัวที่ FtpRemote ห่อไว้ตรวจใบรับรอง
      const resumed: boolean[] = [];
      Object.defineProperty(c, 'prepareTransfer', { configurable: true, value: async (ftp: any) => {
        const res = await pinned(ftp);
        const s = ftp.dataSocket;
        s.once('secureConnect', () => resumed.push(s.isSessionReused()));
        return res;
      } });
      expect((await f.get('x.txt')).toString()).toBe('x');
      await f.list('');
      expect(resumed).toEqual([true, true]);
    } finally {
      await f.end();
    }
  });
  it('รหัสผ่านผิด → error ทันที ไม่ retry', async () => {
    const bad = newRemote(p, '/upload', 'wrong');
    await expect(bad.stat('x')).rejects.toThrow(authError[p]);
  });
});
