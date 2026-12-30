import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import ssh2 from 'ssh2';
import { ConnectOptions, REMOTE_TIMEOUTS, Remote } from '../../src/remote';
import { cancelled, forgetPassphrase, hostKeyText, sshLogin, trustOnFirstUse } from '../../src/sshAuth';
import type { Config } from '../../src/config';

const { Server, AgentProtocol, utils } = ssh2 as any;
const hostKey = utils.generateKeyPairSync('ed25519');
const plainKey = utils.generateKeyPairSync('ed25519');
const lockedKey = utils.generateKeyPairSync('ed25519', { passphrase: 'open sesame', cipher: 'aes256-ctr', rounds: 4 });
const timeouts = { ...REMOTE_TIMEOUTS };
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  Object.assign(REMOTE_TIMEOUTS, timeouts);
  for (const f of cleanup.splice(0).reverse()) await f();
  vi.restoreAllMocks();
});

/** เซิร์ฟเวอร์ SSH จริงในโปรเซสนี้: auth ตัดสินเอง หลังล็อกอินตอบทุก stat ว่าไม่มีไฟล์ */
async function startServer(auth: (ctx: any, tried: string[]) => void) {
  const tried: string[] = [];
  const sockets = new Set<any>();
  const server = new Server({ hostKeys: [hostKey.private] }, (client: any) => {
    sockets.add(client);
    client.on('error', () => {});
    client.on('authentication', (ctx: any) => { if (ctx.method !== 'none') tried.push(ctx.method); auth(ctx, tried); });
    client.on('ready', () => client.on('session', (accept: any) => accept().on('sftp', (open: any) => {
      const sftp = open();
      sftp.on('STAT', (id: number) => sftp.status(id, utils.sftp.STATUS_CODE.NO_SUCH_FILE));
    })));
  });
  await new Promise<void>(r => { server.listen(0, '127.0.0.1', r); });
  cleanup.push(() => { for (const s of sockets) s.end(); server.close(); });
  const connect = (opts: Partial<ConnectOptions>) => {
    const r = new Remote({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, username: 'tester', ...opts }, '/', async () => {});
    cleanup.push(() => r.end());
    return r;
  };
  return { tried, connect, connections: () => sockets.size, dropAll: () => { for (const s of sockets) s.end(); } };
}

/** ยอมเฉพาะ public key ที่ตรงกัน */
const acceptKey = (pub: string) => (ctx: any) => {
  const key = utils.parseKey(pub);
  if (ctx.method === 'publickey' && ctx.key.data.equals(key.getPublicSSH()) && (!ctx.signature || key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) ctx.accept();
  else ctx.reject(['publickey']);
};
/** password แล้วต่อด้วยรหัส 2FA แบบ AuthenticationMethods password,keyboard-interactive */
const passwordThenCode = (ctx: any) => {
  if (ctx.method === 'password') ctx.password === 'secret' ? ctx.reject(['keyboard-interactive'], true) : ctx.reject(['password', 'keyboard-interactive']);
  else if (ctx.method === 'keyboard-interactive') ctx.prompt([{ prompt: 'Verification code: ', echo: false }], (a: string[]) => (a[0] === '123456' ? ctx.accept() : ctx.reject(['keyboard-interactive'])));
  else ctx.reject(['password', 'keyboard-interactive']);
};

function makeContext() {
  const secrets = new Map<string, string>();
  const state = new Map<string, unknown>();
  const context = {
    secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); }, delete: async (k: string) => { secrets.delete(k); } },
    globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
  } as unknown as vscode.ExtensionContext;
  return { context, secrets, state };
}

describe('SSH login', () => {
  it('a key with a passphrase: asks until it is right, stores only the right one, and logs in with it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'team-sftp-key-'));
    await writeFile(join(root, 'id'), lockedKey.private);
    const { context, secrets } = makeContext();
    const cfg = { privateKeyPath: 'id' } as Config;
    const password = vi.fn();
    const ask = vi.spyOn(vscode.window, 'showInputBox').mockResolvedValueOnce('wrong').mockResolvedValueOnce('open sesame');
    const login = await sshLogin(context, root, cfg, password);
    expect(ask).toHaveBeenCalledTimes(2);
    expect([...secrets.values()]).toEqual(['open sesame']);
    const server = await startServer(acceptKey(lockedKey.public));
    await expect(server.connect(login).stat('x')).resolves.toBeUndefined();

    await sshLogin(context, root, cfg, password);
    expect(ask).toHaveBeenCalledTimes(2); // จำไว้แล้ว ไม่ถามซ้ำ
    await forgetPassphrase(context, root, cfg);
    ask.mockResolvedValueOnce(undefined);
    await expect(sshLogin(context, root, cfg, password)).rejects.toThrow('ยกเลิก');
    expect(secrets.size).toBe(0);
    expect(password).not.toHaveBeenCalled();
  });

  it('keys without a passphrase never prompt, and a file that is not a key says so', async () => {
    const root = await mkdtemp(join(tmpdir(), 'team-sftp-key-'));
    await writeFile(join(root, 'id'), plainKey.private);
    await writeFile(join(root, 'junk'), 'hello');
    const ask = vi.spyOn(vscode.window, 'showInputBox');
    const { context } = makeContext();
    expect((await sshLogin(context, root, { privateKeyPath: 'id' } as Config, vi.fn())).passphrase).toBeUndefined();
    await expect(sshLogin(context, root, { privateKeyPath: 'junk' } as Config, vi.fn())).rejects.toThrow('อ่าน private key');
    expect(ask).not.toHaveBeenCalled();
  });

  it('ssh-agent: logs in with its keys, and explains an agent that is off or empty', async () => {
    let keys = [plainKey];
    const sock = process.platform === 'win32' ? `\\\\.\\pipe\\team-sftp-${randomBytes(4).toString('hex')}` : join(await mkdtemp(join(tmpdir(), 'team-sftp-agent-')), 's');
    const agent = createServer(s => {
      const proto = new AgentProtocol(false);
      proto.on('identities', (req: any) => proto.getIdentitiesReply(req, keys.map(k => utils.parseKey(k.public))));
      proto.on('sign', (req: any, _pub: any, data: Buffer) => proto.signReply(req, utils.parseKey(plainKey.private).sign(data)));
      s.on('error', () => {}).pipe(proto).pipe(s);
    });
    await new Promise<void>(r => { agent.listen(sock, r); });
    cleanup.push(() => agent.close());
    const { context } = makeContext();
    const login = await sshLogin(context, '/', { agent: sock } as Config, vi.fn());
    const server = await startServer(acceptKey(plainKey.public));
    await expect(server.connect(login).stat('x')).resolves.toBeUndefined();

    keys = [];
    await expect(sshLogin(context, '/', { agent: sock } as Config, vi.fn())).rejects.toThrow('ssh-add');
    await expect(sshLogin(context, '/', { agent: `${sock}-off` } as Config, vi.fn())).rejects.toThrow('ต่อ ssh-agent');
  });

  it('2FA: a mistyped code can be retried, waiting for the person is not a timeout, and the session is not dropped when idle', async () => {
    REMOTE_TIMEOUTS.connectMs = 400;
    REMOTE_TIMEOUTS.idleReconnectMs = 1;
    const server = await startServer(passwordThenCode);
    const answers = ['000000', '123456'];
    const prompt = vi.fn(async () => { await new Promise(r => setTimeout(r, 600)); return answers.shift()!; });
    const r = server.connect({ password: 'secret', prompt });
    expect(r.asksUser).toBe(false);
    await r.stat('x');
    expect(prompt.mock.calls).toEqual([['Verification code:', true], ['Verification code:', true]]);
    await new Promise(res => setTimeout(res, 20));
    await r.stat('x');
    expect(server.connections()).toBe(1);
    expect(r.asksUser).toBe(false);
    server.dropAll();
    await vi.waitFor(() => expect(r.asksUser).toBe(true)); // งานเบื้องหลังต้องไม่ต่อใหม่เอง
  });

  it('servers that ask for the password as a question get the saved one, and a wrong saved password is tried once', async () => {
    const server = await startServer(ctx => {
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
      ctx.prompt([{ prompt: 'Password: ', echo: false }], (a: string[]) => (a[0] === 'secret' ? ctx.accept() : ctx.reject(['keyboard-interactive'])));
    });
    const prompt = vi.fn();
    await server.connect({ password: 'secret', prompt }).stat('x');
    expect(server.tried).toEqual(['keyboard-interactive']); // password ปิดอยู่: ไม่ส่งไปให้นับเป็นล็อกอินผิด
    server.tried.length = 0;
    await expect(server.connect({ password: 'old', prompt }).stat('x')).rejects.toThrow('All configured authentication methods failed');
    expect(server.tried).toEqual(['keyboard-interactive']);

    const both = await startServer(passwordThenCode);
    await expect(both.connect({ password: 'old', prompt }).stat('x')).rejects.toThrow('All configured authentication methods failed');
    expect(both.tried).toEqual(['password']);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('closing while the person is still being asked ends at once, and a late answer is ignored', async () => {
    const server = await startServer(passwordThenCode);
    let answer!: (code: string) => void;
    const prompt = vi.fn(() => new Promise<string>(r => { answer = r; }));
    const r = server.connect({ password: 'secret', prompt });
    const waiting = expect(r.stat('x')).rejects.toThrow('Connection closed');
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled());
    await r.end(); // เช่น ผู้ใช้แก้ team-sftp.json ไปเซิร์ฟเวอร์อื่น
    await waiting;
    answer('123456');
    await new Promise(res => setTimeout(res, 50));
    expect(server.connections()).toBe(1);
  }, 3000);

  it('cancelling the code or the fingerprint ends the connection once, with that reason', async () => {
    const server = await startServer(passwordThenCode);
    const prompt = vi.fn(async () => { throw cancelled('ยกเลิกรหัส'); });
    await expect(server.connect({ password: 'secret', prompt }).stat('x')).rejects.toThrow('ยกเลิกรหัส');
    expect(prompt).toHaveBeenCalledTimes(1);
    server.tried.length = 0;
    const declined = server.connect({ password: 'secret', hostVerifier: async () => { throw cancelled('ยกเลิก fingerprint'); } });
    await expect(declined.stat('x')).rejects.toThrow('ยกเลิก fingerprint');
    expect(declined.asksUser).toBe(true); // ตัวตรวจไฟล์เบื้องหลังต้องไม่เปิดหน้าต่างถามซ้ำเอง
    await expect(server.connect({ password: 'secret', hostVerifier: async () => false }).stat('x')).rejects.toThrow('Host denied');
    expect(server.tried).toEqual([]); // ยังไม่ยืนยันเครื่อง: รหัสผ่านต้องไม่ถูกส่งไป
  });
});

describe('trustOnFirstUse', () => {
  const ID = 'teamSftp.hostkey:example.com:22';

  it('asks once, remembers a yes, and refuses a different or missing fingerprint without asking', async () => {
    const { context, state } = makeContext();
    const ask = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('เชื่อถือและเชื่อมต่อ' as any);
    const trust = trustOnFirstUse(context, ID, 'example.com:22');
    expect(await trust(undefined)).toBe(false);
    expect(await trust('')).toBe(false);
    expect(ask).not.toHaveBeenCalled();

    expect(await Promise.all([trust('fp-1', 'ssh-ed25519 SHA256:abc'), trust('fp-1')])).toEqual([true, true]); // สายหลุดแล้วต่อใหม่: หน้าต่างเดียว
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]).toEqual([expect.stringContaining('example.com:22'), { modal: true, detail: expect.stringContaining('ssh-ed25519 SHA256:abc') }, 'เชื่อถือและเชื่อมต่อ']);
    expect(state.get(ID)).toBe('fp-1');
    expect(await trust('fp-2')).toBe(false);
    expect(await trustOnFirstUse(context, ID, 'example.com:22')('fp-1')).toBe(true); // เครื่องที่เคยเชื่อมต่อก่อน 0.5.0 ไม่ถูกถาม
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('remembers nothing when declined, and a second server cannot use the answer given for the first', async () => {
    const { context, state } = makeContext();
    const ask = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValueOnce(undefined);
    const trust = trustOnFirstUse(context, ID, 'example.com:22');
    await expect(trust('fp-1')).rejects.toMatchObject({ retry: false });
    expect(state.size).toBe(0);
    ask.mockResolvedValueOnce('เชื่อถือและเชื่อมต่อ' as any);
    expect(await Promise.all([trust('fp-1'), trust('fp-evil')])).toEqual([true, false]);
  });

  it('shows the host key the way ssh does', () => {
    const pub = utils.parseKey(hostKey.public);
    expect(hostKeyText(pub.getPublicSSH())).toMatch(/^ssh-ed25519 SHA256:[A-Za-z0-9+/]{43}$/);
  });
});
