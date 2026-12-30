import { describe, it, expect, vi } from 'vitest';
import { REMOTE_TIMEOUTS, Remote } from '../../src/remote';

const opts = { host: 'h', port: 22, username: 'u' };
const err = (message: string, code?: string | number) => Object.assign(new Error(message), { code });
const tick = () => new Promise(res => setTimeout(res, 2));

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

  it('เรียกพร้อมกันหลายครั้ง → รันทีละงานไม่ทับซ้อนบน SftpClient เดียวกัน', async () => {
    let active = 0, maxActive = 0;
    const { r, clients } = setup({
      stat: async () => {
        maxActive = Math.max(maxActive, ++active);
        await tick();
        active--;
        return { isFile: true, modifyTime: 0, size: 0 };
      },
    });
    await Promise.all([r.stat('a'), r.stat('b'), r.stat('c'), r.stat('d')]);
    expect(maxActive).toBe(1);
    expect(clients).toHaveLength(1);
  });

  it('stat ใน beforeRename (ระหว่าง putAtomic) ใช้ client เดิม ไม่ deadlock และงานนอก task ยังรอคิว', async () => {
    const order: string[] = [];
    let release!: () => void;
    const { r, clients } = setup({
      exists: async () => 'd',
      put: async () => '',
      stat: async (p: string) => ({ isFile: true, modifyTime: p.endsWith('a.txt') ? 10 : 20, size: 1 }),
      posixRename: async () => { order.push('rename'); return ''; },
      delete: async () => '',
    });
    const put = r.putAtomic('a.txt', Buffer.from('x'), async () => {
      expect(await r.stat('a.txt')).toEqual({ mtime: 10, size: 1 });
      order.push('beforeRename');
      await new Promise<void>(res => { release = res; });
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    let outsideDone = false;
    const outside = r.stat('b.txt').then(s => { outsideDone = true; order.push('outside'); return s; });
    await tick(); await tick();
    expect(outsideDone).toBe(false);
    release();
    const [putRes, outRes] = await Promise.all([put, outside]);
    expect(putRes).toEqual({ mtime: 10, size: 1 });
    expect(outRes).toEqual({ mtime: 20, size: 1 });
    expect(order).toEqual(['beforeRename', 'rename', 'outside']);
    expect(clients).toHaveLength(1);
  });

  it('stat ใน beforeRename ล้มเพราะสายหลุด → retry แค่ชั้นนอก ไม่ retry ซ้อน (4×4)', async () => {
    const { r, clients, sleep } = setup({
      exists: async () => 'd',
      put: async () => '',
      stat: async () => { throw err('boom', 'ECONNRESET'); },
      posixRename: async () => '',
      delete: async () => '',
    });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => { await r.stat('a.txt'); })).rejects.toThrow('boom');
    expect(clients).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('หลัง end() → งานใหม่และงานที่รอคิว reject ทันทีด้วย Connection closed (retry: false) ไม่ต่อใหม่', async () => {
    let release!: () => void;
    const { r, clients, sleep } = setup({
      stat: async (p: string) => {
        if (p.endsWith('first')) await new Promise<void>(res => { release = res; });
        return { isFile: true, modifyTime: 0, size: 0 };
      },
    });
    const first = r.stat('first');
    await vi.waitFor(() => expect(release).toBeDefined());
    const queued = r.stat('queued');
    const ending = r.end();
    await expect(r.stat('after')).rejects.toMatchObject({ message: 'Connection closed', retry: false });
    release();
    await first.catch(() => {});
    await expect(queued).rejects.toMatchObject({ message: 'Connection closed', retry: false });
    await ending;
    expect(clients).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('end() ระหว่างงานล้มเพราะสายหลุด → ไม่ sleep และไม่ retry ต่อใหม่', async () => {
    let fail!: (e: Error) => void;
    const { r, clients, sleep } = setup({
      stat: () => new Promise((_, rej) => { fail = rej; }),
    });
    const p = r.stat('a');
    await vi.waitFor(() => expect(fail).toBeDefined());
    const ending = r.end();
    fail(err('boom', 'ECONNRESET'));
    await expect(p).rejects.toMatchObject({ message: 'Connection closed', retry: false });
    await ending;
    expect(clients).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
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
    expect(deleted[0]).toMatch(/^\/root\/\.ht-a\.txt\.[0-9a-f]{8}\.sftp-tmp$/);
    expect(clients[0].rename).not.toHaveBeenCalled();
  });

  it('เซิร์ฟเวอร์ห้ามเขียน .ht* → ใช้ชื่อธรรมดาแทน อัปโหลดได้เหมือนเดิม', async () => {
    const { r, clients } = setup({ ...base, posixRename: async () => '', put: async (_d: unknown, f: string) => { if (f.includes('/.ht-')) throw err('_put: Permission denied', 3); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    expect(clients[0].posixRename.mock.calls).toEqual([[expect.stringMatching(/^\/root\/a\.txt\.[0-9a-f]{8}\.sftp-tmp$/), '/root/a.txt']]);
  });

  it('สายหลุดระหว่างส่ง ลบไฟล์ชั่วคราวไม่ได้ → ต่อใหม่แล้วลบให้ก่อนส่งรอบสอง', async () => {
    const lost = async () => { throw err('No SFTP connection available', 'ECONNRESET'); };
    const { r, clients } = setup({ ...base, posixRename: async () => '' }, (c, i) => { if (i === 0) { c.put = vi.fn(lost); c.delete = vi.fn(lost); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    expect(clients[1].delete.mock.calls).toEqual([[clients[0].put.mock.calls[0][1], true]]);
    await r.putAtomic('b.txt', Buffer.from('x'), async () => {});
    expect(clients[1].delete).toHaveBeenCalledTimes(1);
  });

  const noPosix = async () => { throw err('posixRename: Server does not support this extended request'); };
  const tmpRe = /^\/root\/\.ht-a\.txt\.[0-9a-f]{8}\.sftp-tmp$/;
  const bakRe = /^\/root\/\.ht-a\.txt\.[0-9a-f]{8}\.bak\.sftp-tmp$/;
  const deleted = (c: any) => c.delete.mock.calls.map((x: any[]) => x[0]);

  it('เซิร์ฟเวอร์ไม่มี posix-rename + ไฟล์ใหม่ (dst ยังไม่มี) → ลอง rename(tmp, dst) ก่อนและสำเร็จเลย ไม่เข้า renameAside', async () => {
    let renamed = false;
    const { r, clients } = setup({
      ...base,
      stat: async () => {
        if (!renamed) throw err('_xstat: No such file: /root/a.txt', 'ENOENT');
        return { isFile: true, modifyTime: 1000, size: 1 };
      },
      posixRename: noPosix,
      rename: async () => { renamed = true; return ''; },
    });
    expect(await r.putAtomic('a.txt', Buffer.from('x'), async () => {})).toEqual({ mtime: 1000, size: 1 });
    expect(clients[0].rename.mock.calls).toHaveLength(1);
    const [[tmp, dst]] = clients[0].rename.mock.calls;
    expect(tmp).toMatch(tmpRe);
    expect(dst).toBe('/root/a.txt');
    expect(deleted(clients[0])).toEqual([]);
  });

  it('เซิร์ฟเวอร์ไม่มี posix-rename + ไฟล์เดิมมีอยู่และ rename ทับไม่ได้ → ย้ายของเดิมออก, rename ของใหม่เข้าที่, แล้วค่อยลบของเดิม', async () => {
    let n = 0;
    const { r, clients } = setup({ ...base, posixRename: noPosix, rename: async () => { if (n++ === 0) throw err('rename: Failure', 4); return ''; } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const [[tmp0, dst0], [dst, bak], [tmp, dst2]] = clients[0].rename.mock.calls;
    expect(tmp0).toMatch(tmpRe);
    expect([dst0, dst, dst2]).toEqual(['/root/a.txt', '/root/a.txt', '/root/a.txt']);
    expect(bak).toMatch(bakRe);
    expect(tmp).toMatch(tmpRe);
    expect(deleted(clients[0])).toEqual([bak]);
  });

  it('เซิร์ฟเวอร์ไม่มี posix-rename + dst ไม่มีแต่ rename ล้ม → ไม่เข้า renameAside ลบ tmp แล้วโยน error เดิม', async () => {
    const { r, clients } = setup({
      ...base,
      stat: async () => { throw err('_xstat: No such file: /root/a.txt', 'ENOENT'); },
      posixRename: noPosix,
      rename: async () => { throw err('rename: Failure', 4); },
    });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('rename: Failure');
    expect(clients[0].rename.mock.calls).toHaveLength(1);
    expect(deleted(clients[0])).toHaveLength(1);
    expect(deleted(clients[0])[0]).toMatch(tmpRe);
  });

  it('เซิร์ฟเวอร์ไม่มี posix-rename + rename ล้มเพราะสายหลุด → ไม่เข้า renameAside แต่ retry ทั้งงาน', async () => {
    let n = 0;
    const { r, clients } = setup({
      ...base,
      posixRename: noPosix,
      rename: async () => { if (n++ === 0) throw err('read ECONNRESET', 'ECONNRESET'); return ''; },
    });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    expect(clients).toHaveLength(2);
    expect(clients[0].rename.mock.calls).toHaveLength(1);
  });

  it('เซิร์ฟเวอร์ไม่มี posix-rename + rename ล้มเพราะ Permission denied → ไม่เข้า renameAside ลบ tmp แล้วโยน error', async () => {
    const { r, clients } = setup({
      ...base,
      posixRename: noPosix,
      rename: async () => { throw err('rename: Permission denied', 3); },
    });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Permission denied');
    expect(clients[0].rename.mock.calls).toHaveLength(1);
    expect(deleted(clients[0])[0]).toMatch(tmpRe);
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
    let n = 0;
    const { r, clients, sleep } = setup({
      ...base,
      posixRename: noPosix,
      rename: async (from: string) => {
        if (n++ === 0) throw err('rename: Failure', 4);
        if (from !== '/root/a.txt') throw err('rename: Unexpected close event');
      },
    });
    const e = await r.putAtomic('a.txt', Buffer.from('x'), async () => {}).catch(x => x);
    const bak = clients[0].rename.mock.calls[1][1];
    expect(e.message).toContain(bak);
    expect(deleted(clients[0])).not.toContain(bak);
    expect(deleted(clients[0])).not.toContain('/root/a.txt');
    expect(sleep).not.toHaveBeenCalled();
    expect(clients).toHaveLength(1);
  });

  it('ย้ายของเดิมออกแล้วสายหลุด → error บอกชื่อ bak และไม่ retry', async () => {
    let n = 0;
    const { r, clients, sleep } = setup({
      ...base,
      posixRename: noPosix,
      rename: async (from: string) => {
        if (n++ === 0) throw err('rename: Failure', 4);
        if (from === '/root/a.txt') throw err('rename: Unexpected close event');
      },
    });
    const e = await r.putAtomic('a.txt', Buffer.from('x'), async () => {}).catch(x => x);
    expect(e.message).toContain(clients[0].rename.mock.calls[1][1]);
    expect(sleep).not.toHaveBeenCalled();
    expect(clients).toHaveLength(1);
  });

  it('รักษาสิทธิ์ไฟล์เดิมบน Linux (0755, 0600) ด้วย chmod(tmp, mode & 0o7777) ก่อน rename', async () => {
    const order: string[] = [];
    const { r: r755, clients: c755 } = setup({
      ...base,
      stat: async () => ({ isFile: true, mode: 0o100755, modifyTime: 0, size: 1 }),
      chmod: async (p: string, m: number) => { order.push(`chmod:${m.toString(8)}`); return p; },
      posixRename: async () => { order.push('rename'); return ''; },
    });
    await r755.putAtomic('run.sh', Buffer.from('#!/bin/sh'), async () => {});
    expect(c755[0].chmod).toHaveBeenCalledTimes(1);
    expect(c755[0].chmod.mock.calls[0][0]).toMatch(/^\/root\/\.ht-run\.sh\.[0-9a-f]{8}\.sftp-tmp$/);
    expect(c755[0].chmod.mock.calls[0][1]).toBe(0o755);
    expect(order).toEqual(['chmod:755', 'rename']);

    const { r: r600, clients: c600 } = setup({
      ...base,
      stat: async () => ({ isFile: true, mode: 0o100600, modifyTime: 0, size: 1 }),
      chmod: async () => '',
      posixRename: async () => '',
    });
    await r600.putAtomic('secret.env', Buffer.from('K=V'), async () => {});
    expect(c600[0].chmod.mock.calls[0][1]).toBe(0o600);
  });

  it('ไฟล์ใหม่ไม่เรียก chmod และถ้า chmod ล้มก็ไม่ทำให้ putAtomic พัง', async () => {
    let renamed = false;
    const { r: rNew, clients: cNew } = setup({
      ...base,
      stat: async () => {
        if (!renamed) throw err('No such file', 'ENOENT');
        return { isFile: true, mode: 0o100644, modifyTime: 0, size: 1 };
      },
      chmod: async () => '',
      posixRename: async () => { renamed = true; return ''; },
    });
    await rNew.putAtomic('new.txt', Buffer.from('x'), async () => {});
    expect(cNew[0].chmod).not.toHaveBeenCalled();

    const { r: rErr, clients: cErr } = setup({
      ...base,
      stat: async () => ({ isFile: true, mode: 0o100755, modifyTime: 0, size: 1 }),
      chmod: async () => { throw err('chmod: Operation unsupported'); },
      posixRename: async () => '',
    });
    await expect(rErr.putAtomic('a.txt', Buffer.from('x'), async () => {})).resolves.toEqual({ mtime: 0, size: 1 });
    expect(cErr[0].chmod).toHaveBeenCalledTimes(1);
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

describe('Remote: stability (keepalive, timeout watchdog, stale reconnect)', () => {
  it('ส่ง keepaliveInterval และ keepaliveCountMax ตอน connect', async () => {
    const { r, clients } = setup({ stat: async () => ({ isFile: true, modifyTime: 1000, size: 1 }) });
    await r.stat('a');
    expect(clients[0].connect).toHaveBeenCalledWith(expect.objectContaining({ keepaliveInterval: 15_000, keepaliveCountMax: 3 }));
  });

  it('คำสั่งค้างไม่ตอบ (hang) → watchdog ตัด socket ที่ค้างแล้วต่อใหม่สำเร็จ ไม่หมุนค้างถาวร', async () => {
    const origOp = REMOTE_TIMEOUTS.opMs;
    REMOTE_TIMEOUTS.opMs = 40;
    try {
      let calls = 0;
      const destroySpy = vi.fn();
      const { r, clients } = setup(
        {
          stat: async () => {
            if (calls++ === 0) return new Promise(() => {}); // ค้างตลอดกาล
            return { isFile: true, modifyTime: 2000, size: 5 };
          },
        },
        (c, i) => { if (i === 0) c.client = { destroy: destroySpy }; },
      );
      expect(await r.stat('a')).toEqual({ mtime: 2000, size: 5 });
      expect(destroySpy).toHaveBeenCalled();
      expect(clients).toHaveLength(2);
    } finally {
      REMOTE_TIMEOUTS.opMs = origOp;
    }
  });

  it('ส่ง/รับไฟล์นานเกิน transferMs แต่ยังเดินอยู่ → ไม่ถูกตัด และข้อมูลครบทุก byte', async () => {
    const orig = REMOTE_TIMEOUTS.transferMs;
    REMOTE_TIMEOUTS.transferMs = 600;
    try {
      const data = Buffer.alloc(9_000_000, 'abcdefg');
      const slow = () => new Promise(res => setTimeout(res, 40));
      const got: Buffer[] = [];
      const { r, clients } = setup({
        exists: async () => 'd', chmod: async () => '', posixRename: async () => '', delete: async () => '',
        stat: async () => ({ isFile: true, modifyTime: 1000, size: data.length }),
        put: async (src: AsyncIterable<Buffer>) => { for await (const b of src) { got.push(b); await slow(); } },
        get: async (_p: string, dst: NodeJS.WritableStream) => { for (const b of got) { dst.write(b); await slow(); } },
      });
      const t = Date.now();
      await r.putAtomic('big.zip', data, async () => {});
      expect(Date.now() - t).toBeGreaterThan(600);
      expect(Buffer.concat(got).equals(data)).toBe(true);
      expect((await r.get('big.zip')).equals(data)).toBe(true);
      expect(clients).toHaveLength(1);
    } finally {
      REMOTE_TIMEOUTS.transferMs = orig;
    }
  });

  it('ส่งไฟล์แล้วหยุดนิ่งกลางทาง → ตัดเมื่อเงียบครบ transferMs แล้วส่งใหม่ทั้งไฟล์', async () => {
    const orig = REMOTE_TIMEOUTS.transferMs;
    REMOTE_TIMEOUTS.transferMs = 60;
    try {
      let calls = 0;
      let sent = Buffer.alloc(0);
      const { r, clients } = setup({
        exists: async () => 'd', chmod: async () => '', posixRename: async () => '', delete: async () => '',
        stat: async () => ({ isFile: true, modifyTime: 1000, size: 3 }),
        put: async (src: AsyncIterable<Buffer>) => {
          if (calls++ === 0) return new Promise(() => {});
          for await (const b of src) sent = Buffer.concat([sent, b]);
        },
      });
      await r.putAtomic('a.txt', Buffer.from('abc'), async () => {});
      expect(sent.toString()).toBe('abc');
      expect(clients).toHaveLength(2);
    } finally {
      REMOTE_TIMEOUTS.transferMs = orig;
    }
  });

  it('connection เดิมที่เปิดค้างไว้หลุดระหว่างงานใหม่ → ต่อใหม่ทันทีโดยไม่ต้องรอ sleep', async () => {
    let calls = 0;
    const { r, clients, sleep } = setup({
      stat: async () => {
        if (++calls === 2) throw err('read ECONNRESET', 'ECONNRESET');
        return { isFile: true, modifyTime: 1000, size: 1 };
      },
    });
    expect(await r.stat('first')).toEqual({ mtime: 1000, size: 1 });
    expect(await r.stat('second')).toEqual({ mtime: 1000, size: 1 });
    expect(clients).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('ปล่อย connection ว่างเกิน idleReconnectMs → ปิดของเก่าแล้วต่อใหม่ก่อนส่งคำสั่ง', async () => {
    const origIdle = REMOTE_TIMEOUTS.idleReconnectMs;
    REMOTE_TIMEOUTS.idleReconnectMs = 10;
    try {
      const { r, clients } = setup({ stat: async () => ({ isFile: true, modifyTime: 1000, size: 1 }) });
      await r.stat('a');
      await new Promise(res => setTimeout(res, 25));
      await r.stat('b');
      expect(clients).toHaveLength(2);
      expect(clients[0].end).toHaveBeenCalled();
    } finally {
      REMOTE_TIMEOUTS.idleReconnectMs = origIdle;
    }
  });
});
