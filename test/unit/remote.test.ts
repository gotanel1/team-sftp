import { describe, it, expect, vi } from 'vitest';
import { Remote } from '../../src/remote';

const opts = { host: 'h', port: 22, username: 'u' };
const err = (message: string, code?: string) => Object.assign(new Error(message), { code });

/** สร้าง Remote ที่ใช้ client ปลอม; methods คือ method ของ client ที่ test ต้องการ */
function setup(methods: Record<string, (...a: any[]) => any> = {}, tweak?: (c: any, i: number) => void) {
  const clients: any[] = [];
  const sleep = vi.fn(async () => {});
  const r = new Remote(opts, '/root', sleep, () => {
    const c: any = {
      connect: vi.fn(async () => { await new Promise(res => setTimeout(res, 5)); }),
      on: vi.fn(),
      end: vi.fn(async () => true),
      ...Object.fromEntries(Object.entries(methods).map(([k, f]) => [k, vi.fn(f)])),
    };
    tweak?.(c, clients.length);
    clients.push(c);
    return c;
  });
  return { r, clients, sleep };
}

describe('Remote.run', () => {
  it('error ของ connection → retry แล้วสำเร็จ และปิด client ที่เสีย', async () => {
    let calls = 0;
    const { r, clients, sleep } = setup({ stat: async () => { if (calls++ === 0) throw err('boom', 'ECONNRESET'); return { isFile: true, modifyTime: 1000, size: 3 }; } });
    expect(await r.stat('a')).toEqual({ mtime: 1000, size: 3 });
    expect(clients).toHaveLength(2);
    expect(clients[0].end).toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('error อื่น → โยนทันที ไม่ retry และไม่ทิ้ง connection', async () => {
    const { r, clients, sleep } = setup({ stat: async () => { throw err('stat: Permission denied /upload/appended.log'); } });
    await expect(r.stat('a')).rejects.toThrow('Permission denied');
    await expect(r.stat('a')).rejects.toThrow('Permission denied');
    expect(clients).toHaveLength(1);
    expect(clients[0].end).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('connect ล้มแบบไม่ retry (รหัสผิด) → ครั้งต่อไปต่อใหม่ ไม่ค้าง error เดิม', async () => {
    const { r, clients } = setup({ stat: async () => { throw err('_xstat: No such file: /root/a', 'ENOENT'); } }, (c, i) => {
      if (i === 0) c.connect = vi.fn(async () => { throw err('All configured authentication methods failed'); });
    });
    await expect(r.stat('a')).rejects.toThrow(/authentication/);
    expect(await r.stat('a')).toBeUndefined();
    expect(clients).toHaveLength(2);
  });

  it('retry ครบ 3 ครั้งแล้วยอมแพ้ และแจ้ง offline', async () => {
    const { r, clients, sleep } = setup({ stat: async () => { throw err('list: Unexpected close event'); } });
    const offline = vi.fn();
    r.onOffline = offline;
    await expect(r.stat('a')).rejects.toThrow('Unexpected close event');
    expect(clients).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(offline).toHaveBeenCalledWith(true);
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN'])('เน็ตหลุด/DNS ล้มตอน connect (%s) → retry', async code => {
    const { r, clients, sleep } = setup({ stat: async () => ({ isFile: true, modifyTime: 0, size: 0 }) }, (c, i) => {
      if (i === 0) c.connect = vi.fn(async () => { throw err(`getaddrinfo ${code} h`, code); });
    });
    expect(await r.stat('a')).toEqual({ mtime: 0, size: 0 });
    expect(clients).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('เรียกพร้อมกันหลายครั้ง → ต่อ connection เดียว', async () => {
    const { r, clients } = setup({ stat: async () => ({ isFile: true, modifyTime: 0, size: 0 }) });
    await Promise.all([r.stat('a'), r.stat('b'), r.stat('c'), r.stat('d')]);
    expect(clients).toHaveLength(1);
    expect(clients[0].connect).toHaveBeenCalledTimes(1);
  });
});

describe('Remote.stat', () => {
  it('symlink ไปหาไฟล์ นับเป็นไฟล์ (stat ตาม link) แต่โฟลเดอร์ไม่นับ', async () => {
    const { r } = setup({ stat: async (p: string) => ({ isFile: p.endsWith('link'), modifyTime: 2000, size: 1 }) });
    expect(await r.stat('link')).toEqual({ mtime: 2000, size: 1 });
    expect(await r.stat('dir')).toBeUndefined();
  });
});

describe('Remote.putAtomic', () => {
  const base = { exists: async () => 'd', put: async () => '', stat: async () => ({ isFile: true, modifyTime: 0, size: 1 }), delete: async () => '', rename: async () => '' };

  it('posixRename ล้มเพราะเหตุอื่น → ไม่ลบไฟล์จริง โยน error และลบ tmp', async () => {
    const { r, clients } = setup({ ...base, posixRename: async () => { throw err('posixRename: Permission denied'); } });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Permission denied');
    const deleted = clients[0].delete.mock.calls.map((c: any[]) => c[0]);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatch(/^\/root\/a\.txt\.[0-9a-f]{8}\.sftp-tmp$/);
    expect(clients[0].rename).not.toHaveBeenCalled();
  });

  const noPosix = async () => { throw err('posixRename: Server does not support this extended request'); };
  const tmpRe = /^\/root\/a\.txt\.[0-9a-f]{8}\.sftp-tmp$/;
  const bakRe = /^\/root\/a\.txt\.[0-9a-f]{8}\.bak\.sftp-tmp$/;
  const deleted = (c: any) => c.delete.mock.calls.map((x: any[]) => x[0]);

  it('เซิร์ฟเวอร์ไม่มี posix-rename → ย้ายของเดิมออก, rename ของใหม่เข้าที่, แล้วค่อยลบของเดิม', async () => {
    const { r, clients } = setup({ ...base, posixRename: noPosix });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const [[dst, bak], [tmp, dst2]] = clients[0].rename.mock.calls;
    expect([dst, dst2]).toEqual(['/root/a.txt', '/root/a.txt']);
    expect(bak).toMatch(bakRe);
    expect(tmp).toMatch(tmpRe);
    expect(deleted(clients[0])).toEqual([bak]);
  });

  it('ย้ายของเดิมออกแล้ว rename ของใหม่ไม่ได้ → ย้ายของเดิมกลับ ไม่ลบไฟล์จริง', async () => {
    const { r, clients } = setup({ ...base, posixRename: noPosix, rename: async (from: string) => { if (tmpRe.test(from)) throw err('rename: Failure'); } });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('rename: Failure');
    const last = clients[0].rename.mock.calls.at(-1);
    expect(last[0]).toMatch(bakRe);
    expect(last[1]).toBe('/root/a.txt');
    expect(deleted(clients[0])).not.toContain('/root/a.txt');
  });

  it('ย้ายกลับก็ไม่ได้ → error บอกชื่อไฟล์เดิม ไม่ลบไฟล์เดิม และไม่ retry', async () => {
    const { r, clients, sleep } = setup({ ...base, posixRename: noPosix, rename: async (from: string) => { if (from !== '/root/a.txt') throw err('rename: Unexpected close event'); } });
    const e = await r.putAtomic('a.txt', Buffer.from('x'), async () => {}).catch(x => x);
    const bak = clients[0].rename.mock.calls[0][1];
    expect(e.message).toContain(bak);
    expect(deleted(clients[0])).not.toContain(bak);
    expect(deleted(clients[0])).not.toContain('/root/a.txt');
    expect(sleep).not.toHaveBeenCalled();
    expect(clients).toHaveLength(1);
  });

  it('ย้ายของเดิมออกแล้วสายหลุด → error บอกชื่อ bak และไม่ retry', async () => {
    const { r, clients, sleep } = setup({ ...base, posixRename: noPosix, rename: async (from: string) => { if (from === '/root/a.txt') throw err('rename: Unexpected close event'); } });
    const e = await r.putAtomic('a.txt', Buffer.from('x'), async () => {}).catch(x => x);
    expect(e.message).toContain(clients[0].rename.mock.calls[0][1]);
    expect(sleep).not.toHaveBeenCalled();
    expect(clients).toHaveLength(1);
  });

  it('งานอื่นสร้างโฟลเดอร์เดียวกันพร้อมกัน (mkdir ชน) → ลองอีกรอบแล้วอัปโหลดต่อได้', async () => {
    let made = false;
    const { r } = setup({ ...base, exists: async () => (made ? 'd' : false), mkdir: async () => { if (!made) { made = true; throw err('mkdir: Failure'); } }, posixRename: async () => '' });
    await expect(r.putAtomic('d/sub/a.txt', Buffer.from('x'), async () => {})).resolves.toBeDefined();
  });

  it('put ล้ม → พยายามลบ tmp', async () => {
    const { r, clients } = setup({ ...base, put: async () => { throw err('put: Permission denied'); } });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Permission denied');
    expect(clients[0].delete.mock.calls[0][0]).toMatch(/\.sftp-tmp$/);
  });
});

describe('Remote.list', () => {
  it('ทิ้งชื่อที่ไม่ปลอดภัยจากเซิร์ฟเวอร์', async () => {
    const e = (name: string, type = '-') => ({ name, type, size: 1, modifyTime: 0 });
    const { r } = setup({ list: async () => [e(''), e('.', 'd'), e('..', 'd'), e('a/b'), e('a\\b'), e('ok.txt'), e('d', 'd'), e('ln', 'l')] });
    expect((await r.list('x')).map(x => x.rel)).toEqual(['x/ok.txt', 'x/d']);
  });
});
