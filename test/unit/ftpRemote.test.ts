import { describe, it, expect, vi } from 'vitest';
import { FtpRemote } from '../../src/ftpRemote';

const opts = { host: 'h', port: 21, username: 'u', password: 'p', secure: false };
const err = (message: string, code?: string | number) => Object.assign(new Error(message), { code });
const reply = (code: number, text: string) => err(`${code} ${text}`, code); // แบบ FTPError ของ basic-ftp
const tick = () => new Promise(res => setTimeout(res, 2));

/** client ปลอมของ basic-ftp: เหมือนตัวจริงตรงที่สั่งงานซ้อนระหว่างงานยังไม่จบไม่ได้ */
function setup(methods: Record<string, (...a: any[]) => any> = {}, tweak?: (c: any, i: number) => void, o: Record<string, unknown> = {}) {
  const clients: any[] = [];
  const sleep = vi.fn(async () => {});
  const r = new FtpRemote({ ...opts, ...o } as any, '/root', sleep, () => {
    const c: any = { closed: false, busy: false, ftp: { socket: { getPeerCertificate: () => ({ fingerprint256: 'AA:BB' }) } } };
    const task = (f: (...a: any[]) => any) => vi.fn(async (...a: any[]) => {
      if (c.busy) throw new Error("User launched a task while another one is still running. Forgot to use 'await' or '.then()'?");
      c.busy = true;
      try {
        await tick();
        return await f(...a);
      } finally {
        c.busy = false;
      }
    });
    const all: Record<string, (...a: any[]) => any> = {
      connect: async () => {}, useTLS: async () => {}, login: async () => {}, useDefaultSettings: async () => {},
      ensureDir: async () => {}, cd: async () => {}, uploadFrom: async () => {}, remove: async () => {}, rename: async () => {},
      size: async () => 3, lastMod: async () => new Date(5000),
      ...methods,
    };
    for (const [k, f] of Object.entries(all)) c[k] = task(f);
    c.close = vi.fn(() => { c.closed = true; });
    tweak?.(c, clients.length);
    clients.push(c);
    return c;
  });
  return { r, clients, sleep };
}

describe('FtpRemote: คิว', () => {
  it('เรียกพร้อมกันหลายครั้ง → รันทีละงานบน connection เดียว', async () => {
    const { r, clients } = setup();
    expect(await Promise.all([r.stat('a'), r.stat('b'), r.stat('c'), r.stat('d')])).toEqual(Array(4).fill({ mtime: 5000, size: 3 }));
    expect(clients).toHaveLength(1);
    expect(clients[0].connect).toHaveBeenCalledTimes(1);
  });

  it('stat ใน beforeRename (ระหว่าง putAtomic ยังรันอยู่) ไม่ deadlock และรันก่อน rename', async () => {
    const order: string[] = [];
    const { r, clients } = setup({ rename: async () => { order.push('rename'); } });
    const s = await r.putAtomic('a.txt', Buffer.from('x'), async () => {
      expect(await r.stat('a.txt')).toEqual({ mtime: 5000, size: 3 });
      order.push('stat');
    });
    expect(s).toEqual({ mtime: 5000, size: 3 });
    expect(order).toEqual(['stat', 'rename']);
    expect(clients).toHaveLength(1);
  });

  it('งานที่เรียกนอก task ระหว่าง putAtomic ยังต่อคิว ไม่แทรก', async () => {
    let release!: () => void;
    const { r } = setup();
    const put = r.putAtomic('a.txt', Buffer.from('x'), () => new Promise<void>(res => { release = res; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    let statDone = false;
    const st = r.stat('b').then(() => { statDone = true; });
    await tick(); await tick();
    expect(statDone).toBe(false);
    release();
    await Promise.all([put, st]);
    expect(statDone).toBe(true);
  });
});

describe('FtpRemote: retry', () => {
  it('connection หลุด (Client is closed) → ต่อใหม่แล้วสำเร็จ ปิด client ที่เสีย', async () => {
    let calls = 0;
    const { r, clients, sleep } = setup({ size: async () => { if (calls++ === 0) throw err('Client is closed because Server sent FIN packet unexpectedly, closing connection.'); return 3; } });
    expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
    expect(clients).toHaveLength(2);
    expect(clients[0].close).toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it.each([['421', reply(421, 'Timeout (300 seconds): closing control connection')], ['ECONNRESET', err('read ECONNRESET', 'ECONNRESET')], ['EAI_AGAIN', err('getaddrinfo EAI_AGAIN h', 'EAI_AGAIN')]])(
    '%s → retry', async (_, e) => {
      const { r, clients, sleep } = setup({}, (c, i) => { if (i === 0) c.connect = vi.fn(async () => { throw e; }); });
      expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
      expect(clients).toHaveLength(2);
      expect(sleep).toHaveBeenCalledTimes(1);
    },
  );

  it('รหัสผิด (530) → โยนทันที ไม่ retry ครั้งต่อไปต่อใหม่', async () => {
    const { r, clients, sleep } = setup({}, (c, i) => { if (i === 0) c.login = vi.fn(async () => { throw reply(530, 'Login incorrect.'); }); });
    await expect(r.stat('a')).rejects.toMatchObject({ code: 530 });
    expect(sleep).not.toHaveBeenCalled();
    expect(clients[0].close).toHaveBeenCalled();
    expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
    expect(clients).toHaveLength(2);
  });

  it('reply อื่น (550) → โยนทันที ไม่ retry และไม่ทิ้ง connection', async () => {
    const { r, clients, sleep } = setup({ downloadTo: async () => { throw reply(550, '/root/Timeout (x): Permission denied'); } });
    await expect(r.get('Timeout (x)')).rejects.toThrow('Permission denied');
    await expect(r.get('Timeout (x)')).rejects.toThrow('Permission denied');
    expect(clients).toHaveLength(1);
    expect(clients[0].close).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retry ครบ 3 ครั้งแล้วยอมแพ้ และแจ้ง offline', async () => {
    const { r, clients, sleep } = setup({ size: async () => { throw err('Socket closed due to transmission error (control socket)'); } });
    const offline = vi.fn();
    r.onOffline = offline;
    await expect(r.stat('a')).rejects.toThrow('transmission error');
    expect(clients).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(offline).toHaveBeenCalledWith(true);
  });
});

describe('FtpRemote.stat / list / get', () => {
  it('ไม่มีไฟล์หรือเป็นโฟลเดอร์ (550) → undefined', async () => {
    const { r } = setup({ size: async (p: string) => { throw reply(550, `${p}: not a regular file`); } });
    expect(await r.stat('dir')).toBeUndefined();
  });

  it('ใช้ path เต็มเสมอ (ensureDir เปลี่ยน cwd)', async () => {
    const { r, clients } = setup();
    await r.stat('a/b.txt');
    expect(clients[0].size).toHaveBeenCalledWith('/root/a/b.txt');
    expect(clients[0].lastMod).toHaveBeenCalledWith('/root/a/b.txt');
  });

  it('list: ทิ้งชื่อไม่ปลอดภัยและ symlink, mtime เป็น ms, ไม่มีเวลา → NaN (ไม่เท่ากับ stat ใดๆ)', async () => {
    const f = (name: string, type: 'f' | 'd' | 'l' = 'f', modifiedAt: Date | null = new Date(7000)) =>
      ({ name, size: 1, modifiedAt: modifiedAt ?? undefined, isFile: type === 'f', isDirectory: type === 'd', isSymbolicLink: type === 'l' });
    const { r, clients } = setup({ list: async () => [f(''), f('.', 'd'), f('..', 'd'), f('a/b'), f('a\\b'), f('ok.txt'), f('d', 'd'), f('ln', 'l'), f('old.txt', 'f', null)] });
    const out = await r.list('x');
    expect(clients[0].list).toHaveBeenCalledWith('/root/x');
    expect(out.map(e => e.rel)).toEqual(['x/ok.txt', 'x/d', 'x/old.txt']);
    expect(out[0]).toEqual({ rel: 'x/ok.txt', isDir: false, stat: { mtime: 7000, size: 1 } });
    expect(out[1].isDir).toBe(true);
    expect(out[2].stat.mtime).toBeNaN();
  });

  it('get ไฟล์ที่ไม่มี → 550 จาก SIZE ไม่เปิด data connection (กัน 550 แข่งกับ socket ถูกตัด)', async () => {
    const { r, clients } = setup({ size: async () => { throw reply(550, '/root/a: No such file or directory'); }, downloadTo: async () => {} });
    await expect(r.get('a')).rejects.toMatchObject({ code: 550 });
    expect(clients[0].downloadTo).not.toHaveBeenCalled();
  });

  it('list โฟลเดอร์ที่ไม่มี → 550 จาก CWD ไม่เปิด data connection', async () => {
    const { r, clients } = setup({ cd: async () => { throw reply(550, '/root/x: No such file or directory'); }, list: async () => [] });
    await expect(r.list('x')).rejects.toMatchObject({ code: 550 });
    expect(clients[0].list).not.toHaveBeenCalled();
  });

  it('get คืนเนื้อหาทั้งไฟล์', async () => {
    const { r } = setup({ downloadTo: async (w: NodeJS.WritableStream) => { w.write(Buffer.from('he')); w.write(Buffer.from('llo')); } });
    expect((await r.get('a')).toString()).toBe('hello');
  });
});

describe('FtpRemote.putAtomic', () => {
  const tmpRe = /^\/root\/a\.txt\.[0-9a-f]{8}\.sftp-tmp$/;

  it('สร้างโฟลเดอร์แม่ อัปโหลดเป็น tmp แล้ว rename', async () => {
    const { r, clients } = setup();
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const c = clients[0];
    expect(c.ensureDir).toHaveBeenCalledWith('/root');
    expect(c.uploadFrom.mock.calls[0][1]).toMatch(tmpRe);
    expect(c.rename.mock.calls[0]).toEqual([c.uploadFrom.mock.calls[0][1], '/root/a.txt']);
    expect(c.remove).not.toHaveBeenCalled();
  });

  it('เซิร์ฟเวอร์ไม่ยอม rename ทับไฟล์ที่มีอยู่ → ลบของเดิมแล้ว rename', async () => {
    let n = 0;
    const { r, clients } = setup({ rename: async () => { if (n++ === 0) throw reply(550, 'Cannot create a file when that file already exists.'); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    expect(clients[0].remove.mock.calls).toEqual([['/root/a.txt']]);
    expect(clients[0].rename).toHaveBeenCalledTimes(2);
  });

  it('rename ล้มเพราะเหตุอื่น → ไม่ลบไฟล์จริง ลบ tmp แล้วโยน error', async () => {
    const { r, clients } = setup({ rename: async () => { throw reply(550, 'a.txt: Rename permission denied'); } });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Rename permission denied');
    const removed = clients[0].remove.mock.calls.map((c: any[]) => c[0]);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatch(tmpRe);
  });

  it('rename ล้มเพราะ connection หลุด → ไม่ลบไฟล์จริง แต่ retry ทั้งงาน', async () => {
    let n = 0;
    const { r, clients } = setup({ rename: async () => { if (n++ === 0) throw err('read ECONNRESET', 'ECONNRESET'); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const removed = clients.flatMap(c => c.remove.mock.calls.map((x: any[]) => x[0]));
    expect(removed).not.toContain('/root/a.txt');
    expect(clients).toHaveLength(2);
  });

  it('อัปโหลดล้ม หรือ beforeRename โยน → ลบ tmp', async () => {
    const a = setup({ uploadFrom: async () => { throw reply(553, 'Could not create file.'); } });
    await expect(a.r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Could not create file');
    expect(a.clients[0].remove.mock.calls[0][0]).toMatch(tmpRe);
    const b = setup();
    await expect(b.r.putAtomic('a.txt', Buffer.from('x'), async () => { throw new Error('race'); })).rejects.toThrow('race');
    expect(b.clients[0].remove.mock.calls[0][0]).toMatch(tmpRe);
    expect(b.clients[0].rename).not.toHaveBeenCalled();
  });
});

describe('FtpRemote: FTPS', () => {
  it('secure → AUTH TLS แล้วส่ง fingerprint ให้ตรวจก่อน login', async () => {
    const certVerifier = vi.fn(() => true);
    const { r, clients } = setup({}, undefined, { secure: true, certVerifier });
    await r.stat('a');
    const c = clients[0];
    expect(c.useTLS.mock.calls[0][0]).toMatchObject({ host: 'h', rejectUnauthorized: false });
    expect(certVerifier).toHaveBeenCalledWith('AA:BB');
    expect(c.login).toHaveBeenCalledWith('u', 'p');
  });

  it('ใบรับรองเปลี่ยน → ปิด connection ไม่ส่งรหัสผ่าน ไม่ retry และ error ตรงกับข้อความ host key เดิม', async () => {
    const { r, clients, sleep } = setup({}, undefined, { secure: true, certVerifier: () => false });
    await expect(r.stat('a')).rejects.toThrow(/Host denied/);
    expect(clients[0].close).toHaveBeenCalled();
    expect(clients[0].login).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('AUTH TLS ไม่ผ่าน → error มี tlsFailed', async () => {
    const { r } = setup({ useTLS: async () => { throw reply(500, 'AUTH not understood'); } }, undefined, { secure: true, certVerifier: () => true });
    await expect(r.stat('a')).rejects.toMatchObject({ code: 500, tlsFailed: true });
  });

  it('secure: false → ไม่เรียก AUTH TLS', async () => {
    const { r, clients } = setup();
    await r.stat('a');
    expect(clients[0].useTLS).not.toHaveBeenCalled();
  });
});
