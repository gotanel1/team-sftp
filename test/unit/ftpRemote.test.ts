import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { FtpRemote } from '../../src/ftpRemote';
import { REMOTE_TIMEOUTS } from '../../src/remote';

const opts = { host: 'h', port: 21, username: 'u', password: 'p', secure: false };
const err = (message: string, code?: string | number) => Object.assign(new Error(message), { code });
const reply = (code: number, text: string) => err(`${code} ${text}`, code); // แบบ FTPError ของ basic-ftp
const tick = () => new Promise(res => setTimeout(res, 2));

/** data socket ปลอมแบบ TLS: destroy(err) แล้ว basic-ftp จะยกเลิกงานด้วย err */
function dataSocket(fingerprint256: string | undefined, reused = false, ready = false) {
  return Object.assign(new EventEmitter(), {
    destroyed: false, err: undefined as Error | undefined, secureConnecting: !ready,
    getCipher: () => ({ name: 'TLS_AES_256_GCM_SHA384' }), // มีค่าตั้งแต่ก่อน handshake เสมอ แบบเดียวกับตอน resume session จริง
    isSessionReused: () => reused,
    getPeerCertificate: () => (fingerprint256 !== undefined ? { fingerprint256 } : {}),
    destroy(e: Error) { this.destroyed = true; this.err = e; },
    write: vi.fn(),
  });
}

/** client ปลอมของ basic-ftp: เหมือนตัวจริงตรงที่สั่งงานซ้อนระหว่างงานยังไม่จบไม่ได้ */
function setup(methods: Record<string, (...a: any[]) => any> = {}, tweak?: (c: any, i: number) => void, { root = '/root', ...o }: Record<string, any> = {}) {
  const clients: any[] = [];
  const sleep = vi.fn(async () => {});
  const r = new FtpRemote({ ...opts, ...o } as any, root, sleep, () => {
    const c: any = { closed: false, busy: false, availableListCommands: ['LIST -a', 'LIST'], dataCert: 'AA:BB', dataReady: false, ftp: { socket: { getPeerCertificate: () => ({ fingerprint256: 'AA:BB' }) } } };
    // เหมือน basic-ftp: ครั้งแรกลองหา strategy แล้วเปลี่ยน prepareTransfer เป็นตัวที่ใช้ได้
    const strategy = async (ftp: any) => { ftp.dataSocket = c.noDataSocket ? undefined : dataSocket(c.dataCert, c.dataReused, c.dataReady); };
    c.prepareTransfer = async (ftp: any) => { c.prepareTransfer = strategy; return strategy(ftp); };
    /** ส่งข้อมูลผ่าน data connection: TLS handshake เสร็จก่อน แล้วค่อยมีข้อมูล */
    c.transfer = async (onData: () => void) => {
      await c.prepareTransfer(c.ftp);
      const sock = c.ftp.dataSocket;
      if (sock && !c.dataReady) sock.emit('secureConnect');
      if (sock?.destroyed) throw sock.err;
      onData();
    };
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
      size: async () => 3, lastMod: async () => new Date(5000), pwd: async () => '/home/u',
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

  it('หลัง end() → งานใหม่และงานที่รอคิว reject ทันทีด้วย Connection closed (retry: false) ไม่ต่อใหม่', async () => {
    let release!: () => void;
    const { r, clients, sleep } = setup();
    const put = r.putAtomic('a.txt', Buffer.from('x'), () => new Promise<void>(res => { release = res; }));
    await vi.waitFor(() => expect(release).toBeDefined());
    const queued = r.stat('queued');
    await r.end();
    await expect(r.stat('after')).rejects.toMatchObject({ message: 'Connection closed', retry: false });
    release();
    await put.catch(() => {});
    await expect(queued).rejects.toMatchObject({ message: 'Connection closed', retry: false });
    expect(clients).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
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

  it('list: ทิ้งชื่อไม่ปลอดภัยและ symlink, mtime ปัดเป็นวินาที, ไม่มีเวลา → stat ทีละไฟล์ (ไม่งั้น sync จะดาวน์โหลดซ้ำทุกรอบ)', async () => {
    const f = (name: string, type: 'f' | 'd' | 'l' = 'f', modifiedAt: Date | null = new Date(7250)) =>
      ({ name, size: 1, modifiedAt: modifiedAt ?? undefined, isFile: type === 'f', isDirectory: type === 'd', isSymbolicLink: type === 'l' });
    const { r, clients } = setup({ list: async () => [f(''), f('.', 'd'), f('..', 'd'), f('a/b'), f('a\\b'), f('ok.txt'), f('d', 'd'), f('ln', 'l'), f('old.txt', 'f', null)] });
    const out = await r.list('x');
    expect(clients[0].list).toHaveBeenCalledWith('/root/x');
    expect(out.map(e => e.rel)).toEqual(['x/ok.txt', 'x/d', 'x/old.txt']);
    expect(out[0]).toEqual({ rel: 'x/ok.txt', isDir: false, stat: { mtime: 7000, size: 1 } });
    expect(out[1].isDir).toBe(true);
    expect(out[2].stat).toEqual({ mtime: 5000, size: 3 });
    expect(clients[0].size.mock.calls).toEqual([['/root/x/old.txt']]);
  });

  it('list({ needStat: false }): ข้าม SIZE/MDTM สำหรับ Remote Explorer', async () => {
    const f = (name: string, type: 'f' | 'd' = 'f', modifiedAt?: Date) =>
      ({ name, size: 42, modifiedAt, isFile: type === 'f', isDirectory: type === 'd', isSymbolicLink: false });
    const { r, clients } = setup({ list: async () => [f('no-mtime.php'), f('sub', 'd')] });
    const out = await r.list('app', { needStat: false });
    expect(clients[0].list).toHaveBeenCalledWith('/root/app');
    expect(clients[0].size).not.toHaveBeenCalled();
    expect(clients[0].lastMod).not.toHaveBeenCalled();
    expect(out).toEqual([
      { rel: 'app/no-mtime.php', isDir: false, stat: { mtime: 0, size: 42 } },
      { rel: 'app/sub', isDir: true, stat: { mtime: 0, size: 42 } },
    ]);
  });

  it('stat ใช้ MLST (fact เดียวกับ MLSD ของ list) ถ้ามี และปัดเป็นวินาที', async () => {
    const mlst = (facts: string) => async () => ({ code: 250, message: `250-Start of list for /root/a\n ${facts} /root/a\n250 End of list` });
    const { r, clients } = setup({ send: mlst('modify=20200913122640.789;size=12;type=file;UNIX.mode=0644;') }, c => { c.availableListCommands = ['MLSD', 'LIST -a', 'LIST']; });
    expect(await r.stat('a')).toEqual({ mtime: Date.UTC(2020, 8, 13, 12, 26, 40), size: 12 });
    expect(clients[0].send).toHaveBeenCalledWith('MLST /root/a');
    expect(clients[0].size).not.toHaveBeenCalled();
    const zero = setup({ send: mlst('modify=20200913122640;size=0;type=file;') }, c => { c.availableListCommands = ['MLSD']; });
    expect(await zero.r.stat('a')).toEqual({ mtime: Date.UTC(2020, 8, 13, 12, 26, 40), size: 0 });
    expect(zero.clients[0].size).not.toHaveBeenCalled();
    const dir = setup({ send: mlst('modify=20200913122640;type=dir;') }, c => { c.availableListCommands = ['MLSD']; });
    expect(await dir.r.stat('a')).toBeUndefined();
    const link = setup({ send: mlst('modify=20200913122640;type=OS.unix=slink:/x;') }, c => { c.availableListCommands = ['MLSD']; });
    expect(await link.r.stat('a')).toEqual({ mtime: 5000, size: 3 }); // link: ใช้ SIZE/MDTM ซึ่งตาม link เหมือน SFTP
    const gone = setup({ send: async () => { throw reply(550, '/root/a: No such file or directory'); } }, c => { c.availableListCommands = ['MLSD']; });
    expect(await gone.r.stat('a')).toBeUndefined();
  });

  it.each([500, 502, 504])('MLST ตอบ %i → ปิด mlst แล้ว fallback เป็น SIZE + MDTM (ครั้งต่อไปไม่เรียก MLST ซ้ำ)', async code => {
    const { r, clients } = setup(
      { send: async () => { throw reply(code, 'MLST not implemented'); } },
      c => { c.availableListCommands = ['MLSD']; },
    );
    expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
    expect(await r.stat('b')).toEqual({ mtime: 5000, size: 3 });
    expect(clients[0].send).toHaveBeenCalledTimes(1);
    expect(clients[0].size).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ขาด modify', 'size=12;type=file;'],
    ['modify รูปแบบผิด', 'modify=bad;size=12;type=file;'],
    ['ขาด size', 'modify=20200913122640;type=file;'],
    ['size ว่าง', 'modify=20200913122640;size=;type=file;'],
    ['size ไม่ใช่ตัวเลข', 'modify=20200913122640;size=abc;type=file;'],
  ])('MLST fact ไม่ครบ/ผิด (%s) → fallback เป็น SIZE + MDTM แทนที่จะคืนปี 1899 หรือ NaN', async (_, facts) => {
    const { r, clients } = setup(
      { send: async () => ({ code: 250, message: `250-Start\n ${facts} /root/a\n250 End` }) },
      c => { c.availableListCommands = ['MLSD']; },
    );
    expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
    expect(clients[0].size).toHaveBeenCalledWith('/root/a');
    expect(clients[0].lastMod).toHaveBeenCalledWith('/root/a');
  });

  it('ไม่มี MLST → SIZE + MDTM ปัดเป็นวินาที', async () => {
    const { r } = setup({ lastMod: async () => new Date(5999) });
    expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
  });

  it('remotePath แบบ relative → แปลงเป็น path เต็มจาก pwd ครั้งเดียว (ensureDir/cd เปลี่ยน cwd)', async () => {
    const { r, clients } = setup({}, undefined, { root: 'httpdocs' });
    await r.putAtomic('a/b.txt', Buffer.from('x'), async () => {});
    await r.stat('a/b.txt');
    const c = clients[0];
    expect(c.ensureDir).toHaveBeenCalledWith('/home/u/httpdocs/a');
    expect(c.rename.mock.calls[0][1]).toBe('/home/u/httpdocs/a/b.txt');
    expect(c.size).toHaveBeenLastCalledWith('/home/u/httpdocs/a/b.txt');
    expect(c.pwd).toHaveBeenCalledTimes(1);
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
  const tmpRe = /^\/root\/\.ht-a\.txt\.[0-9a-f]{8}\.sftp-tmp$/;

  it('สร้างโฟลเดอร์แม่ อัปโหลดเป็น tmp แล้ว rename', async () => {
    const { r, clients } = setup();
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const c = clients[0];
    expect(c.ensureDir).toHaveBeenCalledWith('/root');
    expect(c.uploadFrom.mock.calls[0][1]).toMatch(tmpRe);
    expect(c.rename.mock.calls[0]).toEqual([c.uploadFrom.mock.calls[0][1], '/root/a.txt']);
    expect(c.remove).not.toHaveBeenCalled();
  });

  const exists = () => reply(550, 'Cannot create a file when that file already exists.');
  const bakRe = /^\/root\/\.ht-a\.txt\.[0-9a-f]{8}\.bak\.sftp-tmp$/;

  it.each([
    ['already exists.', exists],
    ['File exists', () => reply(550, 'Rename/move failure: File exists')],
  ])('เซิร์ฟเวอร์ไม่ยอม rename ทับ (%s) → ย้ายของเดิมออก, rename ของใหม่เข้าที่, แล้วค่อยลบของเดิม', async (_, makeErr) => {
    let n = 0;
    const { r, clients } = setup({ rename: async () => { if (n++ === 0) throw makeErr(); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    const c = clients[0];
    const [, [dst, bak], [tmp, dst2]] = c.rename.mock.calls;
    expect([dst, dst2]).toEqual(['/root/a.txt', '/root/a.txt']);
    expect(bak).toMatch(bakRe);
    expect(tmp).toMatch(tmpRe);
    expect(c.remove.mock.calls).toEqual([[bak]]);
  });

  it('ย้ายของเดิมออกแล้ว rename ของใหม่ไม่ได้ → ย้ายของเดิมกลับ ไม่มีไฟล์ไหนหาย', async () => {
    let n = 0;
    const { r, clients } = setup({ rename: async (from: string) => { n++; if (n === 1) throw exists(); if (from.endsWith('.sftp-tmp') && !bakRe.test(from)) throw reply(553, 'Rename failed'); } });
    await expect(r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('553 Rename failed');
    const c = clients[0];
    const last = c.rename.mock.calls.at(-1);
    expect(last[0]).toMatch(bakRe);
    expect(last[1]).toBe('/root/a.txt');
    expect(c.remove.mock.calls.map((x: any[]) => x[0])).not.toContain('/root/a.txt');
  });

  it('ย้ายกลับก็ไม่ได้ → error บอกชื่อไฟล์ของเดิม ไม่ลบทั้งของเดิมและไม่ retry', async () => {
    let n = 0;
    const { r, clients, sleep } = setup({ rename: async (from: string) => { if (n++ === 0) throw exists(); if (from !== '/root/a.txt') throw err('Client is closed because Server closed connection unexpectedly.'); } });
    const e = await r.putAtomic('a.txt', Buffer.from('x'), async () => {}).catch(x => x);
    const bak = clients[0].rename.mock.calls[1][1];
    expect(e.message).toContain(bak);
    expect(clients[0].remove.mock.calls.map((x: any[]) => x[0])).not.toContain(bak);
    expect(sleep).not.toHaveBeenCalled();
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

  it('เซิร์ฟเวอร์ห้ามเขียน .ht* (553) → ใช้ชื่อธรรมดาแทน อัปโหลดได้เหมือนเดิม', async () => {
    const { r, clients } = setup({ uploadFrom: async (_d: unknown, f: string) => { if (f.includes('/.ht-')) throw reply(553, 'Prohibited file name'); } });
    await r.putAtomic('a.txt', Buffer.from('x'), async () => {});
    expect(clients[0].rename.mock.calls).toEqual([[expect.stringMatching(/^\/root\/a\.txt\.[0-9a-f]{8}\.sftp-tmp$/), '/root/a.txt']]);
  });

  it('อัปโหลดล้ม หรือ beforeRename โยน → ลบ tmp', async () => {
    const a = setup({ uploadFrom: async () => { throw reply(552, 'Quota exceeded.'); } });
    await expect(a.r.putAtomic('a.txt', Buffer.from('x'), async () => {})).rejects.toThrow('Quota exceeded');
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

  it('รอผู้ใช้ยืนยันนานกว่า connectMs ได้, กดยกเลิก → ไม่ login ไม่ retry และงานเบื้องหลังรู้ว่าห้ามถามซ้ำ', async () => {
    const { connectMs } = REMOTE_TIMEOUTS;
    REMOTE_TIMEOUTS.connectMs = 50;
    try {
      const slow = setup({}, undefined, { secure: true, certVerifier: async () => { await new Promise(res => setTimeout(res, 200)); return true; } });
      await slow.r.stat('a');
      expect(slow.clients).toHaveLength(1);
      expect(slow.r.asksUser).toBe(false);
      const certVerifier = vi.fn(async () => { throw Object.assign(new Error('ยกเลิก'), { retry: false }); });
      const no = setup({}, undefined, { secure: true, certVerifier });
      await expect(no.r.stat('a')).rejects.toThrow('ยกเลิก');
      expect(certVerifier).toHaveBeenCalledTimes(1);
      expect(no.clients[0].login).not.toHaveBeenCalled();
      expect(no.r.asksUser).toBe(true);
    } finally {
      REMOTE_TIMEOUTS.connectMs = connectMs;
    }
  });

  it.each([
    ['undefined', {}],
    ['empty string', { fingerprint256: '' }],
  ])('control socket ไม่มี fingerprint256 (%s) → ปิด connection โยน Host denied ไม่เรียก certVerifier และไม่ login', async (_, cert) => {
    const certVerifier = vi.fn(() => true);
    const { r, clients, sleep } = setup({}, c => {
      c.ftp.socket.getPeerCertificate = () => cert;
    }, { secure: true, certVerifier });
    await expect(r.stat('a')).rejects.toThrow(/Host denied/);
    expect(clients[0].close).toHaveBeenCalled();
    expect(certVerifier).not.toHaveBeenCalled();
    expect(clients[0].login).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('ใบรับรองเปลี่ยน → ปิด connection ไม่ส่งรหัสผ่าน ไม่ retry และ error ตรงกับข้อความ host key เดิม', async () => {
    const { r, clients, sleep } = setup({}, undefined, { secure: true, certVerifier: () => false });
    await expect(r.stat('a')).rejects.toThrow(/Host denied/);
    expect(clients[0].close).toHaveBeenCalled();
    expect(clients[0].login).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('data connection ใช้ใบรับรองเดียวกับที่จำไว้ → ส่งข้อมูลได้ (รวมหลัง basic-ftp เปลี่ยน strategy)', async () => {
    const { r } = setup({}, c => { c.downloadTo = vi.fn((w: any) => c.transfer(() => w.write(Buffer.from('ok!')))); }, { secure: true, certVerifier: () => true });
    expect((await r.get('a')).toString()).toBe('ok!');
    expect((await r.get('a')).toString()).toBe('ok!');
  });

  it('data connection resume TLS session ของ control (ไม่มีใบรับรองให้ดู) → ส่งข้อมูลได้', async () => {
    const { r } = setup({}, c => { c.dataCert = undefined; c.dataReused = true; c.downloadTo = vi.fn((w: any) => c.transfer(() => w.write(Buffer.from('ok!')))); }, { secure: true, certVerifier: () => true });
    expect((await r.get('a')).toString()).toBe('ok!');
  });

  it('data connection ใบรับรองไม่ตรงหรือหาย (MITM) → ยกเลิกก่อนรับ/ส่งข้อมูล, Host denied, ไม่ retry', async () => {
    const { r, clients, sleep } = setup({}, c => {
      c.downloadTo = vi.fn((w: any) => c.transfer(() => { c.got = true; w.write(Buffer.from('evil')); }));
      c.uploadFrom = vi.fn(() => c.transfer(() => { c.sent = true; }));
      c.dataCert = 'EV:IL';
    }, { secure: true, certVerifier: () => true });
    await expect(r.get('a')).rejects.toThrow(/Host denied/);
    await expect(r.writeFile('b', Buffer.from('secret'))).rejects.toThrow(/Host denied/);
    expect(clients.some(c => c.got || c.sent)).toBe(false);
    expect(sleep).not.toHaveBeenCalled();

    const missing = setup({}, c => {
      c.downloadTo = vi.fn((w: any) => c.transfer(() => { c.got = true; w.write(Buffer.from('evil')); }));
      c.dataCert = undefined;
      c.dataReused = false;
    }, { secure: true, certVerifier: () => true });
    await expect(missing.r.get('a')).rejects.toThrow(/Host denied/);
    expect(missing.clients[0].got).toBeUndefined();
  });

  it('data connection ที่ handshake เสร็จแล้ว → ตรวจทันทีโดยไม่ต้องรอ secureConnect', async () => {
    const ok = setup({}, c => {
      c.dataReady = true;
      c.dataCert = 'AA:BB';
      c.downloadTo = vi.fn((w: any) => c.transfer(() => w.write(Buffer.from('ok!'))));
    }, { secure: true, certVerifier: () => true });
    expect((await ok.r.get('a')).toString()).toBe('ok!');

    const bad = setup({}, c => {
      c.dataReady = true;
      c.dataCert = 'EV:IL';
      c.downloadTo = vi.fn((w: any) => c.transfer(() => { c.got = true; w.write(Buffer.from('evil')); }));
    }, { secure: true, certVerifier: () => true });
    await expect(bad.r.get('a')).rejects.toThrow(/Host denied/);
    expect(bad.clients[0].got).toBeUndefined();
  });

  // VS Code (BoringSSL): ระหว่างขอ resume session, getCipher() และ getPeerCertificate() คืนค่าของ session เก่าตั้งแต่ก่อน handshake
  it('ก่อน handshake เห็นใบรับรองของ session เก่า แล้วปลายทางใช้ใบอื่น (MITM) → Host denied ก่อนรับข้อมูล', async () => {
    const { r, clients } = setup({}, c => {
      c.downloadTo = vi.fn(async (w: any) => {
        await c.prepareTransfer(c.ftp);
        const sock = c.ftp.dataSocket;
        sock.getPeerCertificate = () => ({ fingerprint256: 'EV:IL' }); // handshake เต็มกับเครื่องปลอม
        sock.secureConnecting = false;
        sock.emit('secureConnect');
        if (sock.destroyed) throw sock.err;
        c.got = true;
        w.write(Buffer.from('bad'));
      });
    }, { secure: true, certVerifier: () => true });
    await expect(r.get('a')).rejects.toThrow(/Host denied/);
    expect(clients[0].got).toBeUndefined();
  });

  it.each([['AA:BB', 1], ['EVIL', 0]])('ใบรับรองของ data connection เป็น %s → write ว่างหลัง handshake %i ครั้ง (ส่ง handshake ให้หมดก่อนไฟล์ว่างปิดสาย เครื่องปลอมต้องไม่ได้อะไรเลย)', async (cert, times) => {
    let sock: any;
    const { r } = setup({}, c => {
      c.dataCert = cert;
      c.uploadFrom = async () => { await c.transfer(() => {}).finally(() => { sock = c.ftp.dataSocket; }); };
    }, { secure: true, certVerifier: () => true });
    await r.putAtomic('empty.txt', Buffer.alloc(0), async () => {}).catch(() => {});
    expect(sock.write.mock.calls).toEqual(Array(times).fill([Buffer.alloc(0)]));
  });

  it('getCipher() ต้องยังไม่มีค่าจนกว่า handshake จะเสร็จ (basic-ftp ใช้ตัดสินว่าเริ่มส่งได้ ไม่งั้นไฟล์ว่างอัปโหลดไม่ได้)', async () => {
    const seen: boolean[] = [];
    const { r } = setup({}, c => {
      c.dataCert = 'EV:IL'; c.dataReused = true;
      c.uploadFrom = vi.fn(async () => {
        await c.prepareTransfer(c.ftp);
        const sock = c.ftp.dataSocket;
        seen.push(sock.getCipher() !== undefined);
        sock.emit('secureConnect');
        seen.push(sock.getCipher() !== undefined);
      });
    }, { secure: true, certVerifier: () => true });
    await r.putAtomic('empty.txt', Buffer.alloc(0), async () => {});
    expect(seen).toEqual([false, true]);
  });

  it('AUTH TLS ล้มเพราะเน็ต (retry ได้) → ไม่ติด tlsFailed', async () => {
    const { r } = setup({ useTLS: async () => { throw err('read ECONNRESET', 'ECONNRESET'); } }, undefined, { secure: true, certVerifier: () => true });
    const e = await r.stat('a').catch(x => x);
    expect(e.code).toBe('ECONNRESET');
    expect(e.tlsFailed).toBeUndefined();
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

describe('FtpRemote: stability (timeouts, stale reconnect, truncated download)', () => {
  it('useTLS ค้างไม่ตอบ → connect watchdog ตัดและต่อใหม่ได้ ไม่ค้างถาวร', async () => {
    const origConnect = REMOTE_TIMEOUTS.connectMs;
    REMOTE_TIMEOUTS.connectMs = 150;
    try {
      const { r, clients } = setup(
        {},
        (c, i) => { if (i === 0) c.useTLS = vi.fn(() => new Promise(() => {})); },
        { secure: true, certVerifier: () => true },
      );
      expect(await r.stat('a')).toEqual({ mtime: 5000, size: 3 });
      expect(clients).toHaveLength(2);
      expect(clients[0].close).toHaveBeenCalled();
    } finally {
      REMOTE_TIMEOUTS.connectMs = origConnect;
    }
  });

  it('downloadTo ค้างไม่ตอบ → transfer watchdog ตัดแล้วต่อใหม่สำเร็จ', async () => {
    const origTransfer = REMOTE_TIMEOUTS.transferMs;
    REMOTE_TIMEOUTS.transferMs = 150;
    try {
      let calls = 0;
      const { r, clients } = setup({
        downloadTo: async (w: NodeJS.WritableStream) => {
          if (calls++ === 0) return new Promise(() => {});
          w.write(Buffer.from('abc'));
        },
      });
      expect((await r.get('a')).toString()).toBe('abc');
      expect(clients).toHaveLength(2);
      expect(clients[0].close).toHaveBeenCalled();
    } finally {
      REMOTE_TIMEOUTS.transferMs = origTransfer;
    }
  });

  it('get ได้ 0 ไบต์ทั้งที่ SIZE > 0 (data connection ขาด) → retry บน connection ใหม่แล้วได้ไฟล์ครบ', async () => {
    let calls = 0;
    const { r, clients } = setup({
      size: async () => 5,
      downloadTo: async (w: NodeJS.WritableStream) => {
        if (calls++ === 0) return; // ส่ง 0 ไบต์
        w.write(Buffer.from('hello'));
      },
    });
    expect((await r.get('a')).toString()).toBe('hello');
    expect(clients).toHaveLength(2);
  });

  it('get ได้ไม่ครบตาม SIZE → retry บน connection ใหม่ ไม่คืนไฟล์ขาด', async () => {
    let calls = 0;
    const { r, clients } = setup({
      size: async () => 5,
      downloadTo: async (w: NodeJS.WritableStream) => { w.write(Buffer.from(calls++ === 0 ? 'he' : 'hello')); },
    });
    expect((await r.get('a')).toString()).toBe('hello');
    expect(clients).toHaveLength(2);
  });

  it('ส่งไฟล์นานเกิน transferMs แต่ยังเดินอยู่ → ไม่ถูกตัด และข้อมูลครบทุก byte', async () => {
    const orig = REMOTE_TIMEOUTS.transferMs;
    REMOTE_TIMEOUTS.transferMs = 600;
    try {
      const data = Buffer.alloc(9_000_000, 'abcdefg');
      const got: Buffer[] = [];
      const { r, clients } = setup({
        uploadFrom: async (src: AsyncIterable<Buffer>) => { for await (const b of src) { got.push(b); await new Promise(res => setTimeout(res, 40)); } },
      });
      const t = Date.now();
      await r.putAtomic('big.zip', data, async () => {});
      expect(Date.now() - t).toBeGreaterThan(600);
      expect(Buffer.concat(got).equals(data)).toBe(true);
      expect(clients).toHaveLength(1);
    } finally {
      REMOTE_TIMEOUTS.transferMs = orig;
    }
  });

  it('list บนเซิร์ฟเวอร์ที่ไม่มี MLSD: stat ทีละไฟล์รวมแล้วนานเกิน opMs → ยังอ่านครบ', async () => {
    const orig = REMOTE_TIMEOUTS.opMs;
    REMOTE_TIMEOUTS.opMs = 150;
    try {
      const { r, clients } = setup({ list: async () => Array.from({ length: 60 }, (_, i) => ({ name: `f${i}`, isFile: true, isDirectory: false, size: 1 })) });
      const t = Date.now();
      expect(await r.list('')).toHaveLength(60);
      expect(Date.now() - t).toBeGreaterThan(150);
      expect(clients).toHaveLength(1);
    } finally {
      REMOTE_TIMEOUTS.opMs = orig;
    }
  });

  it('connection เดิมที่เปิดค้างไว้เจอ 421/FIN → ต่อใหม่ทันทีโดยไม่ต้องรอ sleep', async () => {
    let calls = 0;
    const { r, clients, sleep } = setup({
      size: async () => {
        if (++calls === 2) throw reply(421, 'Idle timeout');
        return 3;
      },
    });
    await r.stat('a');
    expect(await r.stat('b')).toEqual({ mtime: 5000, size: 3 });
    expect(clients).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    [425, 'Unable to build data connection: TLS session of data connection not resumed'],
    [426, 'Failure writing network stream'],
  ])('FTP %i → ปิด connection เดิมแล้วต่อใหม่สำเร็จ', async (code, msg) => {
    let calls = 0;
    const { r, clients } = setup({
      downloadTo: async (w: NodeJS.WritableStream) => {
        if (calls++ === 0) throw reply(code, msg);
        w.write(Buffer.from('ok!'));
      },
    });
    expect((await r.get('a')).toString()).toBe('ok!');
    expect(clients).toHaveLength(2);
    expect(clients[0].close).toHaveBeenCalled();
  });

  it('FTPS data socket TLS handshake ค้าง → ตัดด้วย connectMs timer (ไม่รอจนครบ transferMs)', async () => {
    const origConnect = REMOTE_TIMEOUTS.connectMs;
    const origTransfer = REMOTE_TIMEOUTS.transferMs;
    REMOTE_TIMEOUTS.connectMs = 150;
    REMOTE_TIMEOUTS.transferMs = 5_000;
    try {
      let attempt = 0;
      const { r, clients } = setup({}, c => {
        c.downloadTo = vi.fn(async (w: any) => {
          await c.prepareTransfer(c.ftp);
          const sock = c.ftp.dataSocket;
          if (attempt++ === 0) {
            // จำลอง data socket ไม่ยิง secureConnect เลย รอจน timer เรียก sock.destroy(err)
            await new Promise<void>((_, reject) => {
              const origDestroy = sock.destroy.bind(sock);
              sock.destroy = (e: Error) => { origDestroy(e); reject(e); };
            });
          } else {
            sock.emit('secureConnect');
            w.write(Buffer.from('ok!'));
          }
        });
      }, { secure: true, certVerifier: () => true });
      expect((await r.get('a')).toString()).toBe('ok!');
      expect(clients).toHaveLength(2);
      expect(clients[0].close).toHaveBeenCalled();
    } finally {
      REMOTE_TIMEOUTS.connectMs = origConnect;
      REMOTE_TIMEOUTS.transferMs = origTransfer;
    }
  });
});
