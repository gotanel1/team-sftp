import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import * as ui from '../../src/ui';
import * as transfer from '../../src/transfer';
import * as sync from '../../src/sync';
import { BaseStore } from '../../src/baseStore';
import { BackupStore } from '../../src/backupStore';
import { sha1 } from '../../src/conflict';
import { parseConfigFile } from '../../src/config';
import { Watcher } from '../../src/watcher';
import { SEARCH_LIMITS, activate, parseGitStatusZ, trustOnFirstUse } from '../../src/extension';

const remoteInstances: any[] = [];
const ftpInstances: any[] = [];
let nextRemoteImpl: Partial<Record<string, any>> = {};
let nextFtpImpl: Partial<Record<string, any>> = {};

vi.mock('../../src/remote', async orig => {
  const actual = await orig<typeof import('../../src/remote')>();
  class MockRemote {
    onOffline?: (v: boolean) => void;
    opts: any;
    remotePath: string;
    list = vi.fn(async () => []);
    stat = vi.fn(async () => undefined);
    get = vi.fn(async () => Buffer.alloc(0));
    putAtomic = vi.fn(async () => ({ mtime: 1, size: 1 }));
    writeFile = vi.fn(async () => {});
    end = vi.fn(async () => {});
    constructor(opts: any, remotePath: string) {
      this.opts = opts;
      this.remotePath = remotePath;
      Object.assign(this, nextRemoteImpl);
      remoteInstances.push(this);
    }
  }
  return { ...actual, Remote: MockRemote };
});

vi.mock('../../src/ftpRemote', async orig => {
  const actual = await orig<typeof import('../../src/ftpRemote')>();
  class MockFtpRemote {
    onOffline?: (v: boolean) => void;
    opts: any;
    remotePath: string;
    list = vi.fn(async () => []);
    stat = vi.fn(async () => undefined);
    get = vi.fn(async () => Buffer.alloc(0));
    putAtomic = vi.fn(async () => ({ mtime: 1, size: 1 }));
    writeFile = vi.fn(async () => {});
    end = vi.fn(async () => {});
    constructor(opts: any, remotePath: string) {
      this.opts = opts;
      this.remotePath = remotePath;
      Object.assign(this, nextFtpImpl);
      ftpInstances.push(this);
    }
  }
  return { ...actual, FtpRemote: MockFtpRemote };
});

vi.mock('../../src/ui', async orig => ({
  ...(await orig<typeof ui>()),
  uploadFlow: vi.fn(async () => {}),
  downloadFlow: vi.fn(async () => {}),
  showDiff: vi.fn(async () => {}),
  writeLocal: vi.fn(async () => {}),
}));

vi.mock('../../src/transfer', async orig => ({
  ...(await orig<typeof transfer>()),
  tryUpload: vi.fn(async () => ({ kind: 'uploaded' as const })),
  forceUpload: vi.fn(async () => ({ kind: 'uploaded' as const })),
  fetchRemote: vi.fn(async () => ({ stat: { mtime: 1, size: 4 }, data: Buffer.from('data') })),
}));

vi.mock('../../src/sync', async orig => {
  const actual = await orig<typeof sync>();
  return {
    ...actual,
    buildPlan: vi.fn(async () => ({ upload: [], download: [], conflict: [], deleted: [], skip: [] })),
    walkRemote: vi.fn(async () => new Map()),
    findLocalChanged: vi.fn((...args: Parameters<typeof sync.findLocalChanged>) => actual.findLocalChanged(...args)),
  };
});

const ws = vscode.workspace as any;
const win = vscode.window as any;
const cmds = vscode.commands as any;
const env = vscode.env as any;
const events = (vscode as any)._events;

interface Harness {
  dir: string;
  cleanupDir: string;
  storageDir: string;
  context: any;
  commands: Map<string, (...args: any[]) => any>;
  status: any;
  profileStatus: any;
  output: { name: string; lines: string[]; show: ReturnType<typeof vi.fn>; append: (s: string) => void; appendLine: (s: string) => void; clear: () => void; hide: () => void; dispose: () => void };
  tree: any;
  searchView: any;
  cfgWatcher: any;
  diffProviders: Map<string, vscode.TextDocumentContentProvider>;
  secrets: Map<string, string>;
  globalState: Map<string, unknown>;
  workspaceState: Map<string, unknown>;
  executed: unknown[][];
  dispose(): void;
}

const harnesses: Harness[] = [];

async function setupWorkspace(
  cfg?: Record<string, unknown> | string | null,
  beforeActivate?: (dir: string) => Promise<void>,
  subDir?: string,
): Promise<Harness> {
  const outerDir = await mkdtemp(join(tmpdir(), 'team-sftp-ext-'));
  const dir = subDir ? join(outerDir, subDir) : outerDir;
  if (subDir) await mkdir(dir, { recursive: true });
  const storageDir = await mkdtemp(join(tmpdir(), 'team-sftp-store-'));
  if (cfg !== null) {
    await mkdir(join(dir, '.vscode'), { recursive: true });
    const raw = typeof cfg === 'string'
      ? cfg
      : JSON.stringify(cfg ?? { host: 'example.com', port: 22, username: 'alice', remotePath: '/var/www', uploadOnSave: true, user: 'alice' });
    await writeFile(join(dir, '.vscode', 'team-sftp.json'), raw);
  }
  if (beforeActivate) await beforeActivate(outerDir);

  ws.workspaceFolders = [{ uri: vscode.Uri.file(dir), name: 'proj', index: 0 }];
  ws.textDocuments = [];
  win.activeTextEditor = undefined;
  win.tabGroups = { all: [] };

  const commandsMap = new Map<string, (...args: any[]) => any>();
  const diffProviders = new Map<string, vscode.TextDocumentContentProvider>();
  const secretsMap = new Map<string, string>();
  const globalMap = new Map<string, unknown>();
  const workspaceMap = new Map<string, unknown>();
  const executed: unknown[][] = [];

  const statusItems: any[] = [];
  let outputChannel: any;
  let treeProvider: any;
  let searchViewProvider: any;
  let cfgWatcher: any;

  vi.spyOn(win, 'createStatusBarItem').mockImplementation(() => {
    const item = {
      text: '',
      tooltip: undefined as string | undefined,
      command: undefined as string | undefined,
      backgroundColor: undefined as vscode.ThemeColor | undefined,
      visible: false,
      show() { this.visible = true; },
      hide() { this.visible = false; },
      dispose() { this.visible = false; },
    };
    statusItems.push(item);
    return item;
  });
  vi.spyOn(win, 'createOutputChannel').mockImplementation((...args: any[]) => {
    outputChannel = {
      name: String(args[0] ?? ''),
      lines: [] as string[],
      append(v: string) { this.lines.push(v); },
      appendLine(v: string) { this.lines.push(v); },
      clear() { this.lines.length = 0; },
      show: vi.fn(),
      hide() {},
      dispose() {},
    };
    return outputChannel;
  });
  vi.spyOn(win, 'registerTreeDataProvider').mockImplementation((...args: any[]) => {
    treeProvider = args[1];
    return { dispose() {} };
  });
  vi.spyOn(win, 'registerWebviewViewProvider').mockImplementation((...args: any[]) => {
    searchViewProvider = args[1];
    return { dispose() {} };
  });
  vi.spyOn(ws, 'createFileSystemWatcher').mockImplementation(() => {
    const create = new vscode.EventEmitter<vscode.Uri>();
    const change = new vscode.EventEmitter<vscode.Uri>();
    const del = new vscode.EventEmitter<vscode.Uri>();
    cfgWatcher = {
      onDidCreate: create.event,
      onDidChange: change.event,
      onDidDelete: del.event,
      _create: create,
      _change: change,
      _delete: del,
      dispose() { create.dispose(); change.dispose(); del.dispose(); },
    };
    return cfgWatcher;
  });
  vi.spyOn(ws, 'registerTextDocumentContentProvider').mockImplementation((...args: any[]) => {
    diffProviders.set(args[0], args[1]);
    return { dispose() { diffProviders.delete(args[0]); } };
  });
  vi.spyOn(cmds, 'registerCommand').mockImplementation((...args: any[]) => {
    commandsMap.set(args[0], args[1]);
    return { dispose() { commandsMap.delete(args[0]); } };
  });
  vi.spyOn(cmds, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
    executed.push(args);
    return undefined;
  });

  const context: any = {
    subscriptions: [] as { dispose(): void }[],
    storageUri: vscode.Uri.file(storageDir),
    globalStorageUri: vscode.Uri.file(storageDir),
    secrets: {
      get: vi.fn(async (k: string) => secretsMap.get(k)),
      store: vi.fn(async (k: string, v: string) => { secretsMap.set(k, v); }),
      delete: vi.fn(async (k: string) => { secretsMap.delete(k); }),
    },
    globalState: {
      keys: () => [...globalMap.keys()],
      get: <T>(k: string) => globalMap.get(k) as T | undefined,
      update: vi.fn(async (k: string, v: unknown) => {
        if (v === undefined) globalMap.delete(k);
        else globalMap.set(k, v);
      }),
    },
    workspaceState: {
      keys: () => [...workspaceMap.keys()],
      get: <T>(k: string) => workspaceMap.get(k) as T | undefined,
      update: vi.fn(async (k: string, v: unknown) => {
        if (v === undefined) workspaceMap.delete(k);
        else workspaceMap.set(k, v);
      }),
    },
  };

  activate(context);
  // Let initial async fs.stat(cfgUri) settle
  await flush();

  const h: Harness = {
    dir,
    cleanupDir: outerDir,
    storageDir,
    context,
    commands: commandsMap,
    status: statusItems[0],
    profileStatus: statusItems[1],
    output: outputChannel,
    tree: treeProvider,
    searchView: searchViewProvider,
    cfgWatcher,
    diffProviders,
    secrets: secretsMap,
    globalState: globalMap,
    workspaceState: workspaceMap,
    executed,
    dispose() {
      for (const s of context.subscriptions) s.dispose();
    },
  };
  harnesses.push(h);
  return h;
}

const flush = () => new Promise(r => setTimeout(r, 20));

beforeEach(() => {
  remoteInstances.length = 0;
  ftpInstances.length = 0;
  nextRemoteImpl = {};
  nextFtpImpl = {};
  vi.mocked(ui.uploadFlow).mockResolvedValue(undefined);
  vi.mocked(ui.downloadFlow).mockResolvedValue(undefined);
  vi.mocked(ui.showDiff).mockResolvedValue(undefined);
  vi.mocked(ui.writeLocal).mockResolvedValue(undefined);
  vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });
  vi.mocked(transfer.forceUpload).mockResolvedValue({ kind: 'uploaded' });
  vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 1, size: 4 }, data: Buffer.from('data') });
  vi.mocked(sync.buildPlan).mockResolvedValue({ upload: [], download: [], conflict: [], deleted: [], skip: [] });
  vi.mocked(sync.walkRemote).mockResolvedValue(new Map());
  env.clipboard._text = '';
  vi.spyOn(env.clipboard, 'writeText').mockImplementation(async (...args: any[]) => { env.clipboard._text = String(args[0] ?? ''); });
  vi.spyOn(win, 'showInputBox').mockResolvedValue('secret-pw');
  vi.spyOn(win, 'showWarningMessage').mockResolvedValue(undefined);
  vi.spyOn(win, 'showErrorMessage').mockResolvedValue(undefined);
  vi.spyOn(win, 'showInformationMessage').mockResolvedValue(undefined);
  vi.spyOn(win, 'showQuickPick').mockResolvedValue(undefined);
  vi.spyOn(win, 'showTextDocument').mockResolvedValue(undefined);
  vi.spyOn(win, 'setStatusBarMessage').mockReturnValue({ dispose() {} });
});

afterEach(async () => {
  while (harnesses.length) {
    const h = harnesses.pop()!;
    h.dispose();
    await rm(h.cleanupDir, { recursive: true, force: true, maxRetries: 3 });
    await rm(h.storageDir, { recursive: true, force: true, maxRetries: 3 });
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('package.json contributions', () => {
  it('declares workspaceContains for team-sftp.json, viewsWelcome when !teamSftp.active, and teamSftp.forgetPassword command', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.activationEvents).toEqual(['workspaceContains:.vscode/team-sftp.json']);
    expect(pkg.contributes.languages).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'jsonc', filenames: ['team-sftp.json'] })]),
    );
    expect(pkg.contributes.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'teamSftp.forgetPassword', title: 'Team SFTP: Forget Password' }),
        expect.objectContaining({ command: 'teamSftp.searchInFolder', title: 'Team SFTP: Search in Folder' }),
      ]),
    );
    expect(pkg.contributes.menus['view/item/context']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'teamSftp.searchInFolder', when: 'view == teamSftp.remote && viewItem == dir' }),
      ]),
    );
    expect(pkg.contributes.menus['explorer/context']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'teamSftp.searchInFolder', when: 'teamSftp.active && explorerResourceIsFolder' }),
      ]),
    );
    expect(pkg.contributes.views.teamSftp).toEqual([
      expect.objectContaining({ id: 'teamSftp.searchView', type: 'webview', name: 'Filter', when: 'teamSftp.active' }),
      expect.objectContaining({ id: 'teamSftp.remote', name: 'Remote Explorer' }),
    ]);
    expect(pkg.contributes.viewsWelcome).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          view: 'teamSftp.remote',
          when: '!teamSftp.active',
          contents: expect.stringContaining('[สร้าง team-sftp.json](command:teamSftp.config)'),
        }),
      ]),
    );
  });
});

describe('Req 1: onDidSaveTextDocument, teamSftp.active, and team-sftp.json watcher', () => {
  it('sets teamSftp.active=false when team-sftp.json is missing and does not prompt password or error on save', async () => {
    const h = await setupWorkspace(null);
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', false]);

    const file = join(h.dir, 'index.ts');
    await writeFile(file, 'console.log(1);');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await flush();

    expect(win.showInputBox).not.toHaveBeenCalled();
    expect(win.showErrorMessage).not.toHaveBeenCalled();
    expect(ui.uploadFlow).not.toHaveBeenCalled();
  });

  it('completely ignores a legacy .vscode/sftp.json file when .vscode/team-sftp.json does not exist', async () => {
    const legacyCfg = JSON.stringify({ host: 'legacy.example.com', username: 'old', password: 'plaintext-password', remotePath: '/old', uploadOnSave: true });
    const h = await setupWorkspace(null, async dir => {
      await mkdir(join(dir, '.vscode'), { recursive: true });
      await writeFile(join(dir, '.vscode', 'sftp.json'), legacyCfg);
    });

    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', false]);
    await expect(h.tree.getChildren()).resolves.toEqual([]);

    const file = join(h.dir, 'index.ts');
    await writeFile(file, 'console.log(2);');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await flush();

    expect(win.showInputBox).not.toHaveBeenCalled();
    expect(win.showErrorMessage).not.toHaveBeenCalled();
    expect(ui.uploadFlow).not.toHaveBeenCalled();
    expect(remoteInstances).toHaveLength(0);

    // Running teamSftp.config creates .vscode/team-sftp.json (full JSONC template) without touching .vscode/sftp.json
    await h.commands.get('teamSftp.config')!();
    expect(await readFile(join(h.dir, '.vscode', 'sftp.json'), 'utf8')).toBe(legacyCfg);
    const createdText = await readFile(join(h.dir, '.vscode', 'team-sftp.json'), 'utf8');
    expect(createdText).toContain('"protocol"');
    expect(createdText).toContain('"secure"');
    expect(createdText).toContain('"confirmUpload"');
    expect(createdText).toContain('"danger"');
    expect(createdText).toContain('"user"');
    expect(createdText).toContain('"defaultProfile"');
    expect(createdText).toContain('"profiles"');
    expect(parseConfigFile(createdText).resolve()).toMatchObject({
      protocol: 'sftp',
      secure: true,
      host: 'example.com',
      port: 22,
      username: 'user',
      privateKeyPath: '~/.ssh/id_ed25519',
      remotePath: '/var/www/html',
      uploadOnSave: true,
      confirmUpload: false,
      danger: false,
    });
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', true]);
  });

  it('does not prompt password or upload on save when uploadOnSave is false', async () => {
    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/r', uploadOnSave: false });
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', true]);

    const file = join(h.dir, 'app.ts');
    await writeFile(file, 'x');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await flush();

    expect(win.showInputBox).not.toHaveBeenCalled();
    expect(win.showErrorMessage).not.toHaveBeenCalled();
    expect(ui.uploadFlow).not.toHaveBeenCalled();
  });

  it('does not prompt password or upload on save for ignored files', async () => {
    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/r', uploadOnSave: true, ignore: ['dist'] });
    await mkdir(join(h.dir, 'dist'), { recursive: true });
    const file = join(h.dir, 'dist', 'bundle.js');
    await writeFile(file, 'x');

    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await flush();

    expect(win.showInputBox).not.toHaveBeenCalled();
    expect(ui.uploadFlow).not.toHaveBeenCalled();
  });

  it('calls uploadFlow directly (without outer serial wrapper) when uploadOnSave is true', async () => {
    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/r', uploadOnSave: true, user: 'alice' });
    let busyInUploadFlow: boolean | undefined;
    vi.mocked(ui.uploadFlow).mockImplementation(async (_a, rel) => {
      busyInUploadFlow = ui.busy(rel);
    });

    const file = join(h.dir, 'app.ts');
    await writeFile(file, 'x');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });

    await vi.waitFor(() => {
      expect(ui.uploadFlow).toHaveBeenCalledWith(expect.anything(), 'app.ts', vscode.Uri.file(file), false);
    });
    expect(busyInUploadFlow).toBe(false);
  });

  it('resets app and does not upload when saving .vscode/team-sftp.json', async () => {
    const h = await setupWorkspace();
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);
    expect(h.status.visible).toBe(true);

    events.saveDoc.fire({ uri: vscode.Uri.file(join(h.dir, '.vscode', 'team-sftp.json')) });
    await flush();

    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.status.visible).toBe(false);
    expect(ui.uploadFlow).not.toHaveBeenCalled();
  });

  it('updates teamSftp.active and resets app on external team-sftp.json create/change/delete', async () => {
    const h = await setupWorkspace();
    const watcherReset = vi.spyOn(Watcher.prototype, 'reset');
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);
    expect(h.status.visible).toBe(true);

    h.cfgWatcher._delete.fire(vscode.Uri.file(join(h.dir, '.vscode', 'team-sftp.json')));
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', false]);
    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.status.visible).toBe(false);
    expect(h.status.text).toBe('');
    expect(watcherReset).toHaveBeenCalled();

    // Remote Explorer returns [] cleanly when inactive
    await expect(h.tree.getChildren()).resolves.toEqual([]);
    expect(remoteInstances).toHaveLength(1);

    h.cfgWatcher._create.fire(vscode.Uri.file(join(h.dir, '.vscode', 'team-sftp.json')));
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', true]);
  });
});

describe('Req 2: Remote Explorer via run() and teamSftp.forgetPassword', () => {
  it('deletes stale secret and resets when Remote Explorer hits FTP 530 error', async () => {
    nextFtpImpl = { list: vi.fn(async () => { throw Object.assign(new Error('530 Login incorrect'), { code: 530 }); }) };
    const h = await setupWorkspace({ protocol: 'ftp', host: 'ftp.example.com', port: 21, username: 'bob', remotePath: '/pub', user: 'bob' });
    h.secrets.set('teamSftp:bob@ftp.example.com:21', 'wrong-pw');

    await expect(h.tree.getChildren()).resolves.toEqual([]);
    expect(h.context.secrets.delete).toHaveBeenCalledWith('teamSftp:bob@ftp.example.com:21');
    expect(h.secrets.has('teamSftp:bob@ftp.example.com:21')).toBe(false);
    expect(ftpInstances[0].end).toHaveBeenCalledOnce();
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('530 Login incorrect'));
  });

  it('shows friendly Thai errors from Remote Explorer for host key mismatch, tlsFailed, and port 21 SSH', async () => {
    nextRemoteImpl = { list: vi.fn(async () => { throw new Error('Host denied: verification failed'); }) };
    const h1 = await setupWorkspace({ host: 's1.example.com', port: 21, username: 'alice', remotePath: '/r', user: 'alice' });
    await expect(h1.tree.getChildren()).resolves.toEqual([]);
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Forget Host Key'));

    nextRemoteImpl = { list: vi.fn(async () => { throw new Error('Connection lost before handshake'); }) };
    const h2 = await setupWorkspace({ host: 's2.example.com', port: 21, username: 'alice', remotePath: '/r', user: 'alice' });
    await expect(h2.tree.getChildren()).resolves.toEqual([]);
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('พอร์ต 21 ไม่ใช่ SSH/SFTP'));

    nextFtpImpl = { list: vi.fn(async () => { throw Object.assign(new Error('TLS error'), { tlsFailed: true }); }) };
    const h3 = await setupWorkspace({ protocol: 'ftp', host: 's3.example.com', port: 21, username: 'alice', remotePath: '/r', user: 'alice' });
    await expect(h3.tree.getChildren()).resolves.toEqual([]);
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('"secure": false'));
  });

  it('teamSftp.forgetPassword deletes stored password without prompting and resets', async () => {
    const h = await setupWorkspace({ host: 'example.com', port: 2222, username: 'alice', remotePath: '/r' });
    h.secrets.set('teamSftp:alice@example.com:2222', 'pw123');
    await h.commands.get('teamSftp.forgetPassword')!();

    expect(win.showInputBox).not.toHaveBeenCalled();
    expect(h.secrets.has('teamSftp:alice@example.com:2222')).toBe(false);
    expect(win.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('alice@example.com:2222'));
  });
});

describe('Req 3: dispose / reset cleanup and warnedPlainFtp scope', () => {
  it('does not respawn getApp when disposed while createApp is in-flight', async () => {
    let resolvePw!: (v: string) => void;
    vi.spyOn(win, 'showInputBox').mockImplementation(() => new Promise<string>(r => { resolvePw = r; }));

    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/r', user: 'alice' });
    const pending = h.tree.getChildren();
    await flush();

    // Dispose while showInputBox is still awaiting
    h.dispose();
    resolvePw('pw');
    await expect(pending).resolves.toEqual([]);
    expect(remoteInstances).toHaveLength(1);
    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(win.showInputBox).toHaveBeenCalledTimes(1);
    expect(win.showErrorMessage).not.toHaveBeenCalled();
  });

  it('scopes warnedPlainFtp per activate() session', async () => {
    const h1 = await setupWorkspace({ protocol: 'ftp', secure: false, host: 'f1.example.com', username: 'a', remotePath: '/r', user: 'a' });
    await h1.tree.getChildren();
    expect(win.showWarningMessage).toHaveBeenCalledTimes(1);

    // Same session after reset does not warn twice
    h1.cfgWatcher._change.fire(vscode.Uri.file(join(h1.dir, '.vscode', 'team-sftp.json')));
    await h1.tree.getChildren();
    expect(win.showWarningMessage).toHaveBeenCalledTimes(1);

    // Fresh activate() session warns once again
    const h2 = await setupWorkspace({ protocol: 'ftp', secure: false, host: 'f2.example.com', username: 'b', remotePath: '/r', user: 'b' });
    await h2.tree.getChildren();
    expect(win.showWarningMessage).toHaveBeenCalledTimes(2);
  });
});

describe('Req 4: trustOnFirstUse and scoped teamSftp.forgetHostKey', () => {
  it('trustOnFirstUse rejects empty or undefined fingerprint before pinning', () => {
    const store = new Map<string, string>();
    const ctx: any = {
      globalState: {
        get: (k: string) => store.get(k),
        update: vi.fn((k: string, v: string) => { store.set(k, v); }),
      },
    };
    const trust = trustOnFirstUse(ctx, 'teamSftp.hostkey:example.com:22');
    expect(trust('')).toBe(false);
    expect(trust(undefined)).toBe(false);
    expect(ctx.globalState.update).not.toHaveBeenCalled();

    expect(trust('fp-1')).toBe(true);
    expect(ctx.globalState.update).toHaveBeenCalledWith('teamSftp.hostkey:example.com:22', 'fp-1');
    expect(trust('fp-1')).toBe(true);
    expect(trust('fp-2')).toBe(false);
    expect(trust('')).toBe(false);
  });

  it('forgetHostKey forgets directly when 1 key exists and uses QuickPick when multiple exist', async () => {
    const h = await setupWorkspace({ host: 'cur.example.com', port: 22, username: 'alice', remotePath: '/r' });
    h.globalState.set('teamSftp.hostkey:cur.example.com:22', 'fp-cur');

    // Single key: forgets directly without QuickPick
    await h.commands.get('teamSftp.forgetHostKey')!();
    expect(win.showQuickPick).not.toHaveBeenCalled();
    expect(h.globalState.has('teamSftp.hostkey:cur.example.com:22')).toBe(false);
    expect(win.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('cur.example.com:22'));

    // Multiple keys: QuickPick highlights current workspace first and forgets only picked key
    h.globalState.set('teamSftp.hostkey:cur.example.com:22', 'fp-cur');
    h.globalState.set('teamSftp.hostkey:other.example.com:22', 'fp-other');
    vi.spyOn(win, 'showQuickPick').mockImplementation(async (...args: any[]) => {
      const items = args[0] as any[];
      expect(items[0]).toMatchObject({ label: 'cur.example.com:22', description: 'โปรเจกต์นี้' });
      expect(items[1]).toMatchObject({ label: 'other.example.com:22' });
      expect(items[2]).toMatchObject({ all: true });
      return items[0];
    });
    await h.commands.get('teamSftp.forgetHostKey')!();
    expect(h.globalState.has('teamSftp.hostkey:cur.example.com:22')).toBe(false);
    expect(h.globalState.get('teamSftp.hostkey:other.example.com:22')).toBe('fp-other');

    // Selecting "forget all" clears all host keys
    h.globalState.set('teamSftp.hostkey:cur.example.com:22', 'fp-cur');
    vi.spyOn(win, 'showQuickPick').mockImplementation(async (...args: any[]) => (args[0] as any[]).find(i => i.all));
    await h.commands.get('teamSftp.forgetHostKey')!();
    expect(h.globalState.size).toBe(0);
  });
});

describe('Req 5: read-only diff ContentProvider', () => {
  it('registers team-sftp-diff provider and wires diffUri on App', async () => {
    const h = await setupWorkspace();
    const provider = h.diffProviders.get('team-sftp-diff');
    expect(provider).toBeDefined();

    let capturedApp: ui.App | undefined;
    vi.mocked(ui.uploadFlow).mockImplementation(async a => { capturedApp = a; });
    const file = join(h.dir, 'a.ts');
    await writeFile(file, 'local');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await vi.waitFor(() => {
      expect(capturedApp?.diffUri).toBeTypeOf('function');
    });
    const changedSpy = vi.fn();
    provider!.onDidChange!(changedSpy);
    const uri = capturedApp!.diffUri!('src/a.ts', Buffer.from('remote content'));
    expect(uri.scheme).toBe('team-sftp-diff');
    expect(uri.path).toBe('/src/a.ts');
    expect(changedSpy).toHaveBeenCalledWith(uri);
    expect(provider!.provideTextDocumentContent(uri, {} as any)).toBe('remote content');
  });
});

describe('Req 6: teamSftp.resolve handles a.changed', () => {
  it('lets user inspect diff and dismiss or download files in a.changed when pending/unsent are empty', async () => {
    const h = await setupWorkspace();
    let capturedApp!: ui.App;
    vi.mocked(ui.uploadFlow).mockImplementation(async a => { capturedApp = a; });
    const file = join(h.dir, 'a.ts');
    await writeFile(file, 'local');
    events.saveDoc.fire({ uri: vscode.Uri.file(file) });
    await vi.waitFor(() => {
      expect(capturedApp).toBeDefined();
    });

    capturedApp.changed.add('a.ts');
    capturedApp.refreshStatus();
    expect(h.status.text).toBe('$(warning) SFTP 1');

    // First click ดู diff, then click ไม่สนใจ
    vi.spyOn(win, 'showInformationMessage')
      .mockResolvedValueOnce('ดู diff')
      .mockResolvedValueOnce('ไม่สนใจ');

    await h.commands.get('teamSftp.resolve')!();
    expect(transfer.fetchRemote).toHaveBeenCalledWith(capturedApp.ctx, 'a.ts');
    expect(ui.showDiff).toHaveBeenCalledWith(capturedApp, 'a.ts', vscode.Uri.file(file), Buffer.from('data'));
    expect(capturedApp.changed.has('a.ts')).toBe(false);
    expect(h.status.text).toBe('$(cloud) SFTP');

    // Also supports downloading a changed file
    capturedApp.changed.add('a.ts');
    vi.spyOn(win, 'showInformationMessage').mockResolvedValueOnce('ดาวน์โหลด');
    await h.commands.get('teamSftp.resolve')!();
    expect(ui.downloadFlow).toHaveBeenCalledWith(capturedApp, 'a.ts', vscode.Uri.file(file));
  });
});

describe('Req 7: upload, openRemote, search, syncFolder, and downloadFolder UX', () => {
  it('saves dirty documents before right-click upload and skips files whose save fails/cancels', async () => {
    const h = await setupWorkspace();
    const okFile = join(h.dir, 'ok.txt');
    const stuckFile = join(h.dir, 'stuck.txt');
    await writeFile(okFile, 'old');
    await writeFile(stuckFile, 'stale');

    const okDoc = {
      uri: vscode.Uri.file(okFile),
      isDirty: true,
      save: vi.fn(async () => {
        await writeFile(okFile, 'fresh');
        okDoc.isDirty = false;
        events.saveDoc.fire({ uri: okDoc.uri }); // should be suppressed by savingForUpload
        return true;
      }),
    };
    const stuckDoc = {
      uri: vscode.Uri.file(stuckFile),
      isDirty: true,
      save: vi.fn(async () => false),
    };
    ws.textDocuments = [okDoc, stuckDoc];

    await h.commands.get('teamSftp.upload')!(vscode.Uri.file(okFile), [vscode.Uri.file(okFile), vscode.Uri.file(stuckFile)]);
    await flush();

    expect(okDoc.save).toHaveBeenCalledOnce();
    expect(stuckDoc.save).toHaveBeenCalledOnce();
    expect(ui.uploadFlow).not.toHaveBeenCalled(); // onDidSave was suppressed during save-before-upload
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1);
    expect(transfer.tryUpload).toHaveBeenCalledWith(expect.anything(), 'ok.txt', Buffer.from('fresh'));
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('stuck.txt') }),
    );
  });

  it('gives a clear Thai error when right-click uploading a remote-only folder or file missing locally', async () => {
    const h = await setupWorkspace();
    await h.commands.get('teamSftp.upload')!({ rel: 'remote-only-dir', isDir: true });
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('ไม่พบโฟลเดอร์ remote-only-dir ในเครื่อง'));

    await h.commands.get('teamSftp.upload')!({ rel: 'remote-only.php', isDir: false });
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('ไม่พบไฟล์ remote-only.php ในเครื่อง'));
  });

  it('openRemote downloads and opens via vscode.open (not showTextDocument)', async () => {
    const h = await setupWorkspace();
    let busyDuringDownload: boolean | undefined;
    vi.mocked(ui.downloadFlow).mockImplementation(async (_a, rel) => {
      busyDuringDownload = ui.busy(rel);
    });
    await h.commands.get('teamSftp.openRemote')!('assets/logo.png');

    expect(busyDuringDownload).toBe(false);
    expect(h.executed).toContainEqual(['vscode.open', vscode.Uri.file(join(h.dir, 'assets/logo.png'))]);
    expect(win.showTextDocument).not.toHaveBeenCalled();
  });

  it('openRemote ignores arguments that are not a path instead of showing a raw Node error', async () => {
    const h = await setupWorkspace();
    vi.mocked(ui.downloadFlow).mockClear();
    for (const junk of [undefined, null, 42, '', {}, [], vscode.Uri.file(join(h.dir, 'a.php'))]) {
      await h.commands.get('teamSftp.openRemote')!(junk);
    }
    expect(ui.downloadFlow).not.toHaveBeenCalled();
    expect(win.showErrorMessage).not.toHaveBeenCalled();
  });

  function attachSearchWebview(searchView: any) {
    const receive = new vscode.EventEmitter<unknown>();
    const disposeEvt = new vscode.EventEmitter<void>();
    const posted: any[] = [];
    const view: any = {
      webview: {
        options: {},
        html: '',
        postMessage: vi.fn(async (msg: unknown) => { posted.push(msg); return true; }),
        onDidReceiveMessage: receive.event,
      },
      onDidDispose: disposeEvt.event,
    };
    searchView.resolveWebviewView(view);
    return {
      view,
      posted,
      send: (msg: unknown) => receive.fire(msg),
      dispose: () => disposeEvt.fire(),
      lastState: () => [...posted].reverse().find(m => m.type === 'state')?.state,
    };
  }

  it('search awaits workspaceState.update before reload, does not mutate cached array, and skips unreadable subdirs', async () => {
    const h = await setupWorkspace({ host: 'example.com', port: 22, username: 'alice', remotePath: '/var/www', uploadOnSave: true, user: 'alice', ignore: ['node_modules'] });
    const wv = attachSearchWebview(h.searchView);
    const cachedFiles = ['a.txt', 'node_modules/x.js'];
    const key = 'teamSftp.search:example.com:22:/var/www';
    h.workspaceState.set(key, { files: cachedFiles, at: 1000 });

    const eventsOrder: string[] = [];
    h.context.workspaceState.update.mockImplementation(async (k: string, v: unknown) => {
      await new Promise(r => setTimeout(r, 10));
      if (v === undefined) h.workspaceState.delete(k);
      else h.workspaceState.set(k, v);
      eventsOrder.push(`update:${v === undefined ? 'clear' : 'set'}`);
    });
    nextRemoteImpl = {
      list: vi.fn(async (dir: string) => {
        if (dir === '') {
          eventsOrder.push('list:root');
          return [
            { rel: 'ok.txt', isDir: false, stat: { mtime: 1, size: 1 } },
            { rel: 'secret-dir', isDir: true, stat: { mtime: 1, size: 0 } },
          ];
        }
        throw new Error('Permission denied');
      }),
    };

    await h.commands.get('teamSftp.search')!();
    // Focuses left sidebar Search view and does NOT mutate cached array in place
    expect(h.executed).toContainEqual(['teamSftp.searchView.focus']);
    expect(cachedFiles).toEqual(['a.txt', 'node_modules/x.js']);
    expect(wv.lastState()).toMatchObject({ status: 'ready', items: ['a.txt'], totalFiles: 1 });
    expect(wv.posted).toContainEqual({ type: 'focus' });

    // Clicking reload clears cache BEFORE listing remote, then skips unreadable subdirectory
    wv.send({ type: 'reload' });
    await vi.waitFor(() => {
      expect(wv.lastState()?.message).toContain('ข้าม 1 โฟลเดอร์ที่อ่านไม่ได้');
    });
    expect(eventsOrder.slice(0, 2)).toEqual(['update:clear', 'list:root']);
    expect(wv.lastState()?.items).toContain('ok.txt');
    expect(win.showErrorMessage).not.toHaveBeenCalled();
    // Root checks dir existence (checkDir: true), discovered subdirs skip redundant CWD (checkDir: false); both skip stat
    expect(remoteInstances[0].list).toHaveBeenCalledWith('', { needStat: false, checkDir: true });
    expect(remoteInstances[0].list).toHaveBeenCalledWith('secret-dir', { needStat: false, checkDir: false });
  });

  it('searchInFolder searches only inside the target folder (Remote Explorer, Explorer Uri, and input box) with separate cache', async () => {
    const h = await setupWorkspace();
    const wv = attachSearchWebview(h.searchView);

    nextRemoteImpl = {
      list: vi.fn(async (dir: string) => {
        if (dir === 'app/themes') {
          return [
            { rel: 'app/themes/header.php', isDir: false, stat: { mtime: 1, size: 10 } },
            { rel: 'app/themes/parts', isDir: true, stat: { mtime: 1, size: 0 } },
          ];
        }
        if (dir === 'app/themes/parts') {
          return [{ rel: 'app/themes/parts/nav.php', isDir: false, stat: { mtime: 1, size: 12 } }];
        }
        return [];
      }),
    };

    // 1. Trigger from Remote Explorer directory item
    await h.commands.get('teamSftp.searchInFolder')!({ rel: 'app/themes', isDir: true });
    expect(h.executed).toContainEqual(['teamSftp.searchView.focus']);
    expect(remoteInstances[0].list).toHaveBeenCalledWith('app/themes', { needStat: false, checkDir: true });
    expect(remoteInstances[0].list).toHaveBeenCalledWith('app/themes/parts', { needStat: false, checkDir: false });
    expect(wv.lastState()).toMatchObject({
      startDir: 'app/themes',
      status: 'ready',
      items: ['app/themes/header.php', 'app/themes/parts/nav.php'],
    });
    const folderCacheKey = 'teamSftp.search:example.com:22:/var/www:app/themes';
    expect(h.workspaceState.get(folderCacheKey)).toMatchObject({ files: ['app/themes/header.php', 'app/themes/parts/nav.php'] });

    // Clicking reload on a subfolder search reloads the SAME subfolder
    remoteInstances[0].list.mockClear();
    wv.send({ type: 'reload' });
    await vi.waitFor(() => {
      expect(remoteInstances[0].list).toHaveBeenCalledWith('app/themes', { needStat: false, checkDir: true });
    });
    expect(wv.lastState()?.startDir).toBe('app/themes');

    // 2. Trigger from Explorer folder Uri (uses cached list after reload completes)
    await vi.waitFor(() => expect(wv.lastState()?.status).toBe('ready'));
    wv.send({ type: 'clearScope' });
    await vi.waitFor(() => expect(wv.lastState()?.startDir).toBe(''));
    const localSub = join(h.dir, 'app', 'themes');
    await mkdir(localSub, { recursive: true });
    await h.commands.get('teamSftp.searchInFolder')!(vscode.Uri.file(localSub));
    expect(wv.lastState()).toMatchObject({ startDir: 'app/themes', status: 'ready' });

    // 3. Rejects traversal via Command Palette input
    vi.spyOn(win, 'showInputBox').mockResolvedValueOnce('../outside');
    await h.commands.get('teamSftp.searchInFolder')!();
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('อยู่นอกโปรเจกต์'));
  });

  it('search pauses at safety limits (maxDirs / maxFiles), does not cache partial results, and resumes on "ค้นหาต่อ"', async () => {
    const origLimits = { ...SEARCH_LIMITS };
    SEARCH_LIMITS.maxDirs = 2;
    SEARCH_LIMITS.maxFiles = 3;
    SEARCH_LIMITS.maxCacheFiles = 4;
    try {
      const h = await setupWorkspace();
      const wv = attachSearchWebview(h.searchView);

      const listed: string[] = [];
      nextRemoteImpl = {
        list: vi.fn(async (dir: string) => {
          listed.push(dir);
          if (dir === '') {
            return [
              { rel: 'f1.php', isDir: false, stat: { mtime: 1, size: 1 } },
              { rel: 'd1', isDir: true, stat: { mtime: 1, size: 0 } },
              { rel: 'd2', isDir: true, stat: { mtime: 1, size: 0 } },
            ];
          }
          if (dir === 'd1') {
            return [
              { rel: 'd1/f2.php', isDir: false, stat: { mtime: 1, size: 1 } },
              { rel: 'd1/f3.php', isDir: false, stat: { mtime: 1, size: 1 } },
              { rel: 'd1/f4.php', isDir: false, stat: { mtime: 1, size: 1 } },
            ];
          }
          if (dir === 'd2') {
            return [{ rel: 'd2/f5.php', isDir: false, stat: { mtime: 1, size: 1 } }];
          }
          return [];
        }),
      };

      const key = 'teamSftp.search:example.com:22:/var/www';
      await h.commands.get('teamSftp.search')!();

      // Paused after hitting maxFiles=3 while d1/f4.php and d2 remain
      expect(listed).toEqual(['', 'd1']);
      expect(wv.lastState()).toMatchObject({ status: 'paused', canContinue: true });
      expect(wv.lastState()?.message).toContain('หยุดชั่วคราวเพื่อลดภาระเซิร์ฟเวอร์');
      expect(h.workspaceState.get(key)).toBeUndefined(); // incomplete scan must NOT be cached

      // Clicking "ค้นหาต่อ" resumes from pendingFiles + remaining queue without re-listing '' or 'd1'
      wv.send({ type: 'continue' });

      await vi.waitFor(() => {
        expect(wv.lastState()?.status).toBe('ready');
        expect(wv.lastState()?.message).toBe('5 ไฟล์');
      });
      expect(listed).toEqual(['', 'd1', 'd2']);
      expect(wv.lastState()?.items).toEqual(['d1/f2.php', 'd1/f3.php', 'd1/f4.php', 'd2/f5.php', 'f1.php']);
      // Exceeds maxCacheFiles=4, so oversized result is NOT written into workspaceState
      expect(h.workspaceState.get(key)).toBeUndefined();
    } finally {
      Object.assign(SEARCH_LIMITS, origLimits);
    }
  });

  it('uploadMany wraps conflict loop in try/catch and supports cancellation', async () => {
    const h = await setupWorkspace();
    const f1 = join(h.dir, 'c1.txt');
    const f2 = join(h.dir, 'c2.txt');
    await writeFile(f1, '1');
    await writeFile(f2, '2');

    vi.mocked(transfer.tryUpload).mockResolvedValue({
      kind: 'conflict',
      decision: { kind: 'conflict', reason: 'changed' },
      remoteStat: { mtime: 2, size: 2 },
      remoteContent: Buffer.from('r'),
    });
    vi.mocked(ui.uploadFlow).mockImplementation(async (_a, rel) => {
      if (rel === 'c1.txt') throw new Error('first failed');
    });

    const progressOpts: any[] = [];
    vi.spyOn(win, 'withProgress').mockImplementation(async (opts: any, task: any) => {
      progressOpts.push(opts);
      return task({ report() {} }, { isCancellationRequested: false });
    });

    await h.commands.get('teamSftp.upload')!(vscode.Uri.file(f1), [vscode.Uri.file(f1), vscode.Uri.file(f2)]);
    expect(progressOpts[0].cancellable).toBe(true);
    expect(ui.uploadFlow).toHaveBeenCalledTimes(2);
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('c1.txt: first failed') }),
    );

    // Cancellation stops remaining uploads
    vi.mocked(transfer.tryUpload).mockClear();
    vi.spyOn(win, 'withProgress').mockImplementation(async (_opts: any, task: any) =>
      task({ report() {} }, { isCancellationRequested: true }),
    );
    await h.commands.get('teamSftp.upload')!(vscode.Uri.file(f1), [vscode.Uri.file(f1), vscode.Uri.file(f2)]);
    expect(transfer.tryUpload).not.toHaveBeenCalled();
  });

  it('syncFolder informs user when only deleted files exist, forwards onError, and catches errors in conflict loop', async () => {
    const h = await setupWorkspace();
    vi.mocked(sync.buildPlan).mockImplementationOnce(async (_ctx, _root, _ignored, onError?: (d: string, e: unknown) => void) => {
      onError?.('restricted', new Error('EACCES'));
      return { upload: [], download: [], conflict: [], deleted: ['gone.txt'], skip: [] };
    });

    await h.commands.get('teamSftp.syncFolder')!();
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('restricted: EACCES') }),
    );
    expect(win.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('1 ไฟล์ที่ถูกลบฝั่งเดียว'),
      expect.objectContaining({ modal: true, detail: 'gone.txt' }),
    );

    // Conflict loop continues after error on first conflict
    await writeFile(join(h.dir, 'x.txt'), 'x');
    await writeFile(join(h.dir, 'y.txt'), 'y');
    vi.mocked(sync.buildPlan).mockResolvedValueOnce({ upload: [], download: [], conflict: ['x.txt', 'y.txt'], deleted: [], skip: [] });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValueOnce('เริ่ม sync');
    vi.mocked(transfer.tryUpload).mockResolvedValue({
      kind: 'conflict',
      decision: { kind: 'conflict', reason: 'changed' },
      remoteStat: { mtime: 2, size: 2 },
      remoteContent: Buffer.from('r'),
    });
    vi.mocked(ui.uploadFlow).mockImplementation(async (_a, rel) => {
      if (rel === 'x.txt') throw new Error('boom');
    });

    await h.commands.get('teamSftp.syncFolder')!();
    expect(ui.uploadFlow).toHaveBeenCalledTimes(2);
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('x.txt: boom') }),
    );
  });

  it('downloadFolder shows info message instead of 0-file modal and forwards onError to walkRemote', async () => {
    const h = await setupWorkspace();
    const dirtyUri = vscode.Uri.file(join(h.dir, 'dirty.txt'));
    ws.textDocuments = [{ uri: dirtyUri, isDirty: true }];

    vi.mocked(sync.walkRemote).mockImplementationOnce(async (_r, _ign, _dir, _out, onError?: (d: string, e: unknown) => void) => {
      onError?.('no-access', new Error('550 denied'));
      return new Map([['dirty.txt', { mtime: 1, size: 1 }]]);
    });

    await h.commands.get('teamSftp.downloadFolder')!();

    // Must NOT ask "ดาวน์โหลด 0 ไฟล์?"
    expect(win.showWarningMessage).not.toHaveBeenCalledWith(
      expect.stringContaining('ดาวน์โหลด 0 ไฟล์'),
      expect.anything(),
      expect.anything(),
    );
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('no-access: 550 denied') }),
    );
    expect(win.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('ไม่มีไฟล์ให้ดาวน์โหลด (ข้าม 1 ไฟล์'));

    // Cancellable progress stops download before writing files
    vi.mocked(sync.walkRemote).mockResolvedValueOnce(new Map([['clean.txt', { mtime: 1, size: 1 }]]));
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('ดาวน์โหลด');
    const optsSeen: any[] = [];
    vi.spyOn(win, 'withProgress').mockImplementation(async (opts: any, task: any) => {
      optsSeen.push(opts);
      return task({ report() {} }, { isCancellationRequested: optsSeen.length === 2 });
    });
    vi.mocked(transfer.fetchRemote).mockClear();
    await h.commands.get('teamSftp.downloadFolder')!();
    expect(optsSeen.every(o => o.cancellable === true)).toBe(true);
    expect(transfer.fetchRemote).not.toHaveBeenCalled();
    expect(win.showInformationMessage).toHaveBeenCalledWith('Team SFTP: ยกเลิกการดาวน์โหลด (ดาวน์โหลดแล้ว 0/1 ไฟล์)');

    // Completed folder download reports count in notification and status bar
    vi.spyOn(win, 'withProgress').mockImplementation(async (_opts: any, task: any) =>
      task({ report() {} }, { isCancellationRequested: false }),
    );
    vi.mocked(sync.walkRemote).mockResolvedValueOnce(new Map([['clean.txt', { mtime: 1, size: 1 }]]));
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('ดาวน์โหลด');
    await h.commands.get('teamSftp.downloadFolder')!();
    expect(win.showInformationMessage).toHaveBeenCalledWith('Team SFTP: ดาวน์โหลดเสร็จแล้ว 1/1 ไฟล์');
    expect(win.setStatusBarMessage).toHaveBeenCalledWith('$(check) ดาวน์โหลดเสร็จแล้ว 1/1 ไฟล์', 5000);
  });

  it('downloadFolder never overwrites local edits made since the last sync', async () => {
    const h = await setupWorkspace();
    const bases = new BaseStore(join(h.storageDir, 'bases', sha1(Buffer.from('example.com:22:/var/www'))));
    await writeFile(join(h.dir, 'edited.ts'), 'my work');
    await bases.set('edited.ts', { mtime: 1, size: 3 }, Buffer.from('old'));
    await writeFile(join(h.dir, 'clean.ts'), 'old');
    await bases.set('clean.ts', { mtime: 1, size: 3 }, Buffer.from('old'));
    await writeFile(join(h.dir, 'nobase.ts'), 'local only');

    vi.mocked(sync.walkRemote).mockResolvedValueOnce(new Map([
      ['edited.ts', { mtime: 2, size: 4 }],
      ['clean.ts', { mtime: 2, size: 4 }],
      ['nobase.ts', { mtime: 2, size: 4 }],
    ]));
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('ดาวน์โหลด');
    vi.mocked(ui.writeLocal).mockClear();
    await h.commands.get('teamSftp.downloadFolder')!();

    const written = vi.mocked(ui.writeLocal).mock.calls.map(c => c[1]).sort();
    expect(written).toEqual(['clean.ts', 'nobase.ts']);
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('ข้าม/ไม่สำเร็จ 1'),
      expect.objectContaining({ detail: expect.stringContaining('edited.ts: มีการแก้ในเครื่องที่ยังไม่ได้อัปโหลด') }),
    );
  });
});

describe('no folder open', () => {
  it('every command in package.json asks to open a folder instead of failing with "command not found"', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
    const registered = new Map<string, () => Promise<void>>();
    vi.spyOn(cmds, 'registerCommand').mockImplementation((...args: any[]) => { registered.set(args[0], args[1]); return { dispose() {} }; });
    const exec = vi.spyOn(cmds, 'executeCommand').mockResolvedValue(undefined);
    ws.workspaceFolders = undefined;
    activate({ subscriptions: [], extension: { packageJSON: pkg } } as any);
    expect([...registered.keys()].sort()).toEqual(pkg.contributes.commands.map((c: any) => c.command).sort());

    await registered.get('teamSftp.upload')!();
    expect(win.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('เปิดโฟลเดอร์'), 'เปิดโฟลเดอร์');
    expect(exec).not.toHaveBeenCalled();
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('เปิดโฟลเดอร์');
    await registered.get('teamSftp.config')!();
    expect(exec).toHaveBeenCalledWith('vscode.openFolder');
  });
});

describe('package.json new feature contributions', () => {
  it('declares all 7 new commands and context menu entries with expected when clauses and groups', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.contributes.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'teamSftp.diffWithRemote', title: 'Team SFTP: Diff with Remote' }),
        expect.objectContaining({ command: 'teamSftp.uploadChanged', title: 'Team SFTP: Upload Changed Files' }),
        expect.objectContaining({ command: 'teamSftp.restoreBackup', title: 'Team SFTP: Restore Previous Server Version' }),
        expect.objectContaining({ command: 'teamSftp.switchProfile', title: 'Team SFTP: Switch Profile' }),
        expect.objectContaining({ command: 'teamSftp.showLog', title: 'Team SFTP: Show Output Log' }),
        expect.objectContaining({ command: 'teamSftp.copyRemotePath', title: 'Team SFTP: Copy Remote Path' }),
        expect.objectContaining({ command: 'teamSftp.testConnection', title: 'Team SFTP: Test Connection' }),
      ]),
    );
    expect(pkg.contributes.menus['explorer/context']).toEqual(
      expect.arrayContaining([
        { command: 'teamSftp.diffWithRemote', when: 'teamSftp.active && !explorerResourceIsFolder', group: 'teamSftp@4' },
        { command: 'teamSftp.restoreBackup', when: 'teamSftp.active && !explorerResourceIsFolder', group: 'teamSftp@5' },
      ]),
    );
    expect(pkg.contributes.menus['editor/context']).toEqual(
      expect.arrayContaining([
        { command: 'teamSftp.diffWithRemote', when: 'teamSftp.active', group: 'teamSftp@1' },
      ]),
    );
    expect(pkg.contributes.menus['view/item/context']).toEqual(
      expect.arrayContaining([
        { command: 'teamSftp.diffWithRemote', when: 'view == teamSftp.remote && viewItem == file', group: 'teamSftp@4' },
        { command: 'teamSftp.restoreBackup', when: 'view == teamSftp.remote && viewItem == file', group: 'teamSftp@5' },
        { command: 'teamSftp.copyRemotePath', when: 'view == teamSftp.remote', group: 'teamSftp@6' },
      ]),
    );
  });
});

describe('Multiple profiles, production danger UI, and confirmUpload batch guard', () => {
  const multiCfg = `{
    // JSONC comment + trailing commas
    "username": "deploy",
    "user": "alice",
    "defaultProfile": "staging",
    "profiles": {
      "staging": {
        "host": "staging.example.com",
        "remotePath": "/var/www/staging",
      },
      "production": {
        "host": "prod.example.com",
        "remotePath": "/var/www/html",
        "confirmUpload": true,
      },
    },
  }`;

  it('hides profileStatus for single-config workspace and informs user on switchProfile', async () => {
    const h = await setupWorkspace();
    await h.tree.getChildren();
    expect(h.profileStatus.visible).toBe(false);
    expect(h.status.backgroundColor).toBeUndefined();

    await h.commands.get('teamSftp.switchProfile')!();
    expect(win.showQuickPick).not.toHaveBeenCalled();
    expect(win.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('"profiles"'));
  });

  it('switches profiles, updates workspaceState, applies red errorBackground on danger, and logs switches', async () => {
    const h = await setupWorkspace(multiCfg);
    await vi.waitFor(() => expect(h.profileStatus.visible).toBe(true)); // config โหลดแบบ async หลัง activate
    expect(h.profileStatus.text).toBe('$(server-environment) staging');
    expect(h.profileStatus.backgroundColor).toBeUndefined();

    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);
    expect(remoteInstances[0].opts.host).toBe('staging.example.com');
    expect(h.status.text).toBe('$(cloud) SFTP [staging]');
    expect(h.status.backgroundColor).toBeUndefined();

    // Switch to production via QuickPick
    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any) => {
      expect(items).toHaveLength(2);
      expect(items[0].description).toContain('staging.example.com');
      expect(items[0].description).toContain('ใช้งานอยู่');
      expect(items[1].description).toContain('prod.example.com');
      expect(items[1].description).toContain('⚠ PROD');
      return items[1];
    });

    await h.commands.get('teamSftp.switchProfile')!();
    expect(h.workspaceState.get('teamSftp.profile')).toBe('production');
    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.profileStatus.text).toBe('$(shield) production');
    expect(h.profileStatus.backgroundColor).toEqual(new vscode.ThemeColor('statusBarItem.errorBackground'));
    expect(h.output.lines.some(l => l.includes('PROFILE SWITCH -> production'))).toBe(true);

    // Next remote call connects to production and highlights BOTH status bar items in red
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(2);
    expect(remoteInstances[1].opts.host).toBe('prod.example.com');
    expect(h.status.text).toBe('$(cloud) SFTP [production]');
    expect(h.status.tooltip).toContain('⚠ PRODUCTION');
    expect(h.status.backgroundColor).toEqual(new vscode.ThemeColor('statusBarItem.errorBackground'));
    expect(h.profileStatus.backgroundColor).toEqual(new vscode.ThemeColor('statusBarItem.errorBackground'));

    // Switching back to staging clears errorBackground on both status items
    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any) => items[0]);
    await h.commands.get('teamSftp.switchProfile')!();
    await h.tree.getChildren();
    expect(h.status.backgroundColor).toBeUndefined();
    expect(h.profileStatus.backgroundColor).toBeUndefined();
    expect(h.status.tooltip).not.toContain('⚠ PRODUCTION');
  });

  it('switchProfile shows error message instead of throwing when a profile is incomplete/invalid', async () => {
    const h = await setupWorkspace({
      username: 'deploy',
      profiles: {
        staging: { host: 'staging.example.com', remotePath: '/var/www' },
        broken: { remotePath: '/var/www' }, // missing required host
      },
    });
    await expect(h.commands.get('teamSftp.switchProfile')!()).resolves.toBeUndefined();
    expect(win.showQuickPick).not.toHaveBeenCalled();
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('"host"'));
  });

  it('keeps profileStatus visible after auth failure reset in multi-profile workspaces', async () => {
    nextFtpImpl = { list: vi.fn(async () => { throw Object.assign(new Error('530 Login incorrect'), { code: 530 }); }) };
    const h = await setupWorkspace({
      protocol: 'ftp',
      username: 'deploy',
      defaultProfile: 'staging',
      profiles: {
        staging: { host: 'staging.example.com', remotePath: '/staging' },
        production: { host: 'prod.example.com', remotePath: '/prod' },
      },
    });
    h.secrets.set('teamSftp:deploy@staging.example.com:21', 'wrong-pw');
    await h.tree.getChildren();
    await flush();
    expect(h.secrets.has('teamSftp:deploy@staging.example.com:21')).toBe(false);
    await vi.waitFor(() => expect(h.profileStatus.visible).toBe(true)); // config โหลดแบบ async หลัง activate
    expect(h.profileStatus.text).toBe('$(server-environment) staging');
  });

  it('prompts confirmProductionUpload ONCE for batch uploadMany and syncFolder', async () => {
    const h = await setupWorkspace({
      host: 'prod.example.com',
      username: 'deploy',
      remotePath: '/var/www',
      user: 'alice',
      confirmUpload: true,
      danger: true,
    });
    const f1 = join(h.dir, 'a.txt');
    const f2 = join(h.dir, 'b.txt');
    await writeFile(f1, '1');
    await writeFile(f2, '2');

    // Cancel uploadMany modal -> tryUpload NOT called
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce(undefined);
    await h.commands.get('teamSftp.upload')!(vscode.Uri.file(f1), [vscode.Uri.file(f1), vscode.Uri.file(f2)]);
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('2 ไฟล์'),
      expect.objectContaining({ modal: true }),
      'อัปโหลด',
    );
    expect(transfer.tryUpload).not.toHaveBeenCalled();

    // Confirm uploadMany modal -> uploads both and passes skipConfirm=true to uploadFlow on conflict
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('อัปโหลด');
    vi.mocked(transfer.tryUpload).mockImplementation(async (_ctx, rel) =>
      rel === 'b.txt'
        ? {
            kind: 'conflict',
            decision: { kind: 'conflict', reason: 'changed' },
            remoteStat: { mtime: 2, size: 2 },
            remoteContent: Buffer.from('r'),
          }
        : { kind: 'uploaded' },
    );
    await h.commands.get('teamSftp.upload')!(vscode.Uri.file(f1), [vscode.Uri.file(f1), vscode.Uri.file(f2)]);
    expect(transfer.tryUpload).toHaveBeenCalledTimes(2);
    expect(ui.uploadFlow).toHaveBeenCalledWith(expect.anything(), 'b.txt', vscode.Uri.file(f2), true, true);
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });

    // syncFolder with uploads prompts ONCE; cancel aborts before uploadPool
    vi.mocked(transfer.tryUpload).mockClear();
    vi.mocked(sync.buildPlan).mockResolvedValueOnce({ upload: ['a.txt'], download: [], conflict: [], deleted: [], skip: [] });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValueOnce('เริ่ม sync');
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce(undefined);
    await h.commands.get('teamSftp.syncFolder')!();
    expect(win.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('1 ไฟล์'),
      expect.objectContaining({ modal: true }),
      'อัปโหลด',
    );
    expect(transfer.tryUpload).not.toHaveBeenCalled();

    // syncFolder with download-only skips confirmUpload prompt
    vi.mocked(win.showWarningMessage).mockClear();
    vi.mocked(sync.buildPlan).mockResolvedValueOnce({ upload: [], download: ['a.txt'], conflict: [], deleted: [], skip: [] });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValueOnce('เริ่ม sync');
    await h.commands.get('teamSftp.syncFolder')!();
    expect(win.showWarningMessage).not.toHaveBeenCalled();
  });
});

describe('teamSftp.diffWithRemote', () => {
  it('opens read-only diff for text file from Explorer, Remote Explorer, and active editor', async () => {
    const h = await setupWorkspace();
    const file = join(h.dir, 'index.php');
    await writeFile(file, '<?php echo 1;');
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 1, size: 13 }, data: Buffer.from('<?php echo 2;') });

    // Explorer Uri
    await h.commands.get('teamSftp.diffWithRemote')!(vscode.Uri.file(file));
    expect(ui.showDiff).toHaveBeenCalledWith(expect.anything(), 'index.php', vscode.Uri.file(file), Buffer.from('<?php echo 2;'));

    // Remote Explorer item
    vi.mocked(ui.showDiff).mockClear();
    await h.commands.get('teamSftp.diffWithRemote')!({ rel: 'index.php', isDir: false });
    expect(ui.showDiff).toHaveBeenCalledWith(expect.anything(), 'index.php', vscode.Uri.file(file), Buffer.from('<?php echo 2;'));

    // Active editor
    vi.mocked(ui.showDiff).mockClear();
    win.activeTextEditor = { document: { uri: vscode.Uri.file(file), isDirty: false, save: vi.fn() } };
    await h.commands.get('teamSftp.diffWithRemote')!();
    expect(ui.showDiff).toHaveBeenCalledWith(expect.anything(), 'index.php', vscode.Uri.file(file), Buffer.from('<?php echo 2;'));
  });

  it('warns on binary files, informs on missing remote files, and rejects ignored files', async () => {
    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/r', ignore: ['dist'], user: 'alice' });
    const binFile = join(h.dir, 'logo.png');
    await writeFile(binFile, 'placeholder');
    vi.mocked(transfer.fetchRemote).mockResolvedValueOnce({ stat: { mtime: 1, size: 4 }, data: Buffer.from([0x89, 0x50, 0x00, 0x47]) });

    await h.commands.get('teamSftp.diffWithRemote')!(vscode.Uri.file(binFile));
    expect(ui.showDiff).not.toHaveBeenCalled();
    expect(win.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('ไบนารี'));

    // Missing remote file -> friendly info message
    const newFile = join(h.dir, 'new.ts');
    await writeFile(newFile, 'hello');
    vi.mocked(transfer.fetchRemote).mockRejectedValueOnce(new Error('ไม่มีไฟล์ new.ts บนเซิร์ฟเวอร์'));
    await h.commands.get('teamSftp.diffWithRemote')!(vscode.Uri.file(newFile));
    expect(win.showInformationMessage).toHaveBeenCalledWith('ยังไม่มีไฟล์ new.ts บนเซิร์ฟเวอร์');
    expect(win.showErrorMessage).not.toHaveBeenCalled();

    // Ignored file -> rejected
    await mkdir(join(h.dir, 'dist'), { recursive: true });
    const ignFile = join(h.dir, 'dist', 'app.js');
    await writeFile(ignFile, 'x');
    await h.commands.get('teamSftp.diffWithRemote')!(vscode.Uri.file(ignFile));
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('ignore'));

    // Server-only file missing locally -> friendly Thai info message without calling showDiff
    vi.mocked(transfer.fetchRemote).mockResolvedValueOnce({ stat: { mtime: 1, size: 6 }, data: Buffer.from('remote') });
    await h.commands.get('teamSftp.diffWithRemote')!({ rel: 'remote-only.php', isDir: false });
    expect(ui.showDiff).not.toHaveBeenCalled();
    expect(win.showInformationMessage).toHaveBeenCalledWith('ยังไม่มีไฟล์ remote-only.php ในเครื่อง');
  });
});

describe('teamSftp.uploadChanged', () => {
  it('parseGitStatusZ handles modified, untracked, spaces, renames, copies, deletions, and subdirectory prefix', () => {
    const raw = [
      ' M src/a.ts',
      '?? new file.txt',
      'R  renamed new.ts',
      'old name.ts',
      'C  copied.ts',
      'orig.ts',
      ' D deleted-wt.ts',
      'D  deleted-idx.ts',
      '',
    ].join('\0');
    expect(parseGitStatusZ(raw)).toEqual(['src/a.ts', 'new file.txt', 'renamed new.ts', 'copied.ts']);
    expect(parseGitStatusZ([' M web/index.php', ' M other/outside.php', 'R  web/renamed.php', 'other/old.php', ''].join('\0'), 'web/')).toEqual([
      'index.php',
      'renamed.php',
    ]);
  });

  it('falls back to base comparison outside git, never calls walkRemote, and uploads only selected files', async () => {
    const h = await setupWorkspace();
    const serverHash = sha1(Buffer.from('example.com:22:/var/www'));
    const bases = new BaseStore(join(h.storageDir, 'bases', serverHash));

    await writeFile(join(h.dir, 'same.ts'), 'same');
    await bases.set('same.ts', { mtime: 1, size: 4 }, Buffer.from('same'));
    await writeFile(join(h.dir, 'mod.ts'), 'changed');
    await bases.set('mod.ts', { mtime: 1, size: 3 }, Buffer.from('old'));
    await writeFile(join(h.dir, 'fresh.ts'), 'new-file');

    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any, opts: any) => {
      expect(opts.canPickMany).toBe(true);
      expect(opts.title).toContain('เทียบกับ base');
      expect(items.every((i: any) => i.picked === true)).toBe(true);
      expect(items.map((i: any) => i.rel)).toEqual(['fresh.ts', 'mod.ts']);
      return [items[1]]; // select only mod.ts
    });

    await h.commands.get('teamSftp.uploadChanged')!();
    expect(sync.walkRemote).not.toHaveBeenCalled();
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1);
    expect(transfer.tryUpload).toHaveBeenCalledWith(expect.anything(), 'mod.ts', Buffer.from('changed'));
  });

  it('shows info message when no local files changed', async () => {
    const h = await setupWorkspace();
    const serverHash = sha1(Buffer.from('example.com:22:/var/www'));
    const bases = new BaseStore(join(h.storageDir, 'bases', serverHash));
    await writeFile(join(h.dir, 'ok.ts'), 'ok');
    await bases.set('ok.ts', { mtime: 1, size: 2 }, Buffer.from('ok'));

    await h.commands.get('teamSftp.uploadChanged')!();
    expect(win.showInformationMessage).toHaveBeenCalledWith('ไม่มีไฟล์ที่แก้ในเครื่อง');
    expect(sync.walkRemote).not.toHaveBeenCalled();
  });

  it('in a git repo: also offers edits that are already committed, and lists never-synced files unticked', async () => {
    const execFileAsync = promisify(execFile);
    const h = await setupWorkspace(undefined, async dir => {
      const git = (...args: string[]) => execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir });
      for (const f of ['committed.ts', 'dirty.ts', 'untouched.ts']) await writeFile(join(dir, f), 'v1');
      await git('init');
      await git('add', '.');
      await git('commit', '-m', 'init');
      await writeFile(join(dir, 'committed.ts'), 'v2');
      await git('commit', '-am', 'edit');
      await writeFile(join(dir, 'dirty.ts'), 'v2');
    });
    const bases = new BaseStore(join(h.storageDir, 'bases', sha1(Buffer.from('example.com:22:/var/www'))));
    for (const f of ['committed.ts', 'dirty.ts']) await bases.set(f, { mtime: 1, size: 2 }, Buffer.from('v1'));

    let offered: [string, boolean][] = [];
    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any) => {
      offered = items.map((i: any) => [i.rel, i.picked]);
      return undefined;
    });
    await h.commands.get('teamSftp.uploadChanged')!();
    expect(offered).toEqual([['committed.ts', true], ['dirty.ts', true], ['untouched.ts', false]]);
  });

  it('marks Git changes inside a git repository without calling walkRemote', async () => {
    const execFileAsync = promisify(execFile);
    const h = await setupWorkspace(undefined, async dir => {
      await execFileAsync('git', ['init'], { cwd: dir });
      await writeFile(join(dir, 'tracked.ts'), 'v1');
      await execFileAsync('git', ['add', 'tracked.ts'], { cwd: dir });
      await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: dir });
      await writeFile(join(dir, 'tracked.ts'), 'v2');
    });

    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any, opts: any) => {
      expect(opts.title).toContain('Git');
      expect(items.map((i: any) => i.rel)).toEqual(['tracked.ts']);
      return items;
    });

    await h.commands.get('teamSftp.uploadChanged')!();
    expect(sync.walkRemote).not.toHaveBeenCalled();
    expect(transfer.tryUpload).toHaveBeenCalledWith(expect.anything(), 'tracked.ts', Buffer.from('v2'));
  });

  it('strips git repo prefix when workspace is a nested subdirectory of a git repo', async () => {
    const execFileAsync = promisify(execFile);
    const h = await setupWorkspace(
      undefined,
      async repoDir => {
        await execFileAsync('git', ['init'], { cwd: repoDir });
        await writeFile(join(repoDir, 'sibling.txt'), 's1');
        await writeFile(join(repoDir, 'web', 'index.php'), 'v1');
        await execFileAsync('git', ['add', 'sibling.txt', 'web/index.php'], { cwd: repoDir });
        await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: repoDir });
        await writeFile(join(repoDir, 'sibling.txt'), 's2');
        await writeFile(join(repoDir, 'web', 'index.php'), 'v2');
      },
      'web',
    );

    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any, opts: any) => {
      expect(opts.title).toContain('Git');
      expect(items.map((i: any) => i.rel)).toEqual(['index.php']);
      return items;
    });

    await h.commands.get('teamSftp.uploadChanged')!();
    expect(sync.walkRemote).not.toHaveBeenCalled();
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1);
    expect(transfer.tryUpload).toHaveBeenCalledWith(expect.anything(), 'index.php', Buffer.from('v2'));
  });
});

describe('teamSftp.restoreBackup', () => {
  it('shows info message when no backups exist', async () => {
    const h = await setupWorkspace();
    await h.commands.get('teamSftp.restoreBackup')!();
    expect(win.showInformationMessage).toHaveBeenCalledWith('ยังไม่มีไฟล์สำรองที่บันทึกไว้');
  });

  it('supports diff loop, backs up current remote copy, and restores to server + local file', async () => {
    const h = await setupWorkspace();
    const serverHash = sha1(Buffer.from('example.com:22:/var/www'));
    const store = new BackupStore(join(h.storageDir, 'backups', serverHash));
    const saved = await store.save('app.ts', Buffer.from('old-server-v1'), { reason: 'overwrite', user: 'Somchai', time: Date.now() - 120_000 });

    const localFile = join(h.dir, 'app.ts');
    await writeFile(localFile, 'broken-v2');
    vi.mocked(transfer.fetchRemote).mockResolvedValueOnce({ stat: { mtime: 2, size: 10 }, data: Buffer.from('current-v2') });

    vi.spyOn(win, 'showQuickPick').mockImplementationOnce(async (items: any) => {
      expect(items[0].description).toContain('ก่อนเขียนทับ');
      expect(items[0].description).toContain('Somchai');
      expect(items[0].entry.id).toBe(saved.id);
      return items[0];
    });
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('ดู diff เทียบกับในเครื่อง')
      .mockResolvedValueOnce('กู้คืนขึ้นเซิร์ฟเวอร์')
      .mockResolvedValueOnce('กู้คืน');

    const treeRefreshSpy = vi.spyOn(h.tree, 'refresh');
    await h.commands.get('teamSftp.restoreBackup')!(vscode.Uri.file(localFile));

    expect(ui.showDiff).toHaveBeenCalledWith(expect.anything(), 'app.ts', vscode.Uri.file(localFile), Buffer.from('old-server-v1'));
    expect(transfer.forceUpload).toHaveBeenCalledWith(expect.anything(), 'app.ts', Buffer.from('old-server-v1'), { stat: { mtime: 2, size: 10 }, data: Buffer.from('current-v2') });
    expect(await readFile(localFile, 'utf8')).toBe('old-server-v1');
    // Current remote version was backed up before overwrite
    const afterList = await store.list('app.ts');
    expect(afterList.length).toBe(2);
    expect(await store.read('app.ts', afterList[0].id)).toEqual(Buffer.from('current-v2'));
    expect(h.output.lines.some(l => l.includes('RESTORE OK app.ts'))).toBe(true);
    expect(treeRefreshSpy).toHaveBeenCalledOnce();
    expect(win.setStatusBarMessage).toHaveBeenCalledWith(expect.stringContaining('กู้คืน app.ts ขึ้นเซิร์ฟเวอร์แล้ว'), 5000);
  });

  it('does not overwrite the server when the current copy cannot be read for backup; a missing file is fine', async () => {
    const h = await setupWorkspace();
    const store = new BackupStore(join(h.storageDir, 'backups', sha1(Buffer.from('example.com:22:/var/www'))));
    await store.save('app.ts', Buffer.from('old'), { reason: 'overwrite', time: 1 });
    vi.spyOn(win, 'showQuickPick').mockImplementation(async (items: any) => items[0]);
    const restore = async () => {
      vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('กู้คืนขึ้นเซิร์ฟเวอร์').mockResolvedValueOnce('กู้คืน');
      await h.commands.get('teamSftp.restoreBackup')!(vscode.Uri.file(join(h.dir, 'app.ts')));
    };

    vi.mocked(transfer.fetchRemote).mockRejectedValueOnce(new Error('Timeout (SFTP operation)'));
    await restore();
    expect(transfer.forceUpload).not.toHaveBeenCalled();
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('Timeout'));

    vi.mocked(transfer.fetchRemote).mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await restore();
    expect(transfer.forceUpload).toHaveBeenCalledWith(expect.anything(), 'app.ts', Buffer.from('old'), undefined);
  });

  it('informs cleanly in restoreBackup diff when local file is missing or binary', async () => {
    const h = await setupWorkspace();
    const serverHash = sha1(Buffer.from('example.com:22:/var/www'));
    const store = new BackupStore(join(h.storageDir, 'backups', serverHash));
    await store.save('deleted.ts', Buffer.from('backup-text'), { reason: 'upload', time: Date.now() - 60_000 });

    // Local file does not exist -> diff informs cleanly and loops back to cancel
    vi.spyOn(win, 'showQuickPick')
      .mockImplementationOnce(async (items: any) => items[0])
      .mockImplementationOnce(async (items: any) => items[0]);
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('ดู diff เทียบกับในเครื่อง')
      .mockResolvedValueOnce('ยกเลิก');
    await h.commands.get('teamSftp.restoreBackup')!();
    expect(ui.showDiff).not.toHaveBeenCalled();
    expect(win.showInformationMessage).toHaveBeenCalledWith('ยังไม่มีไฟล์ deleted.ts ในเครื่อง');

    // Local file exists but is binary -> warns and does not open diff
    await writeFile(join(h.dir, 'deleted.ts'), Buffer.from([0x00, 0x01, 0x02]));
    vi.spyOn(win, 'showQuickPick')
      .mockImplementationOnce(async (items: any) => items[0])
      .mockImplementationOnce(async (items: any) => items[0]);
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('ดู diff เทียบกับในเครื่อง')
      .mockResolvedValueOnce('ยกเลิก');
    await h.commands.get('teamSftp.restoreBackup')!();
    expect(ui.showDiff).not.toHaveBeenCalled();
    expect(win.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('ไบนารี'));
  });

  it('picks file from listFiles() when no active file and supports local-only restore (respecting dirty guard)', async () => {
    const h = await setupWorkspace();
    const serverHash = sha1(Buffer.from('example.com:22:/var/www'));
    const store = new BackupStore(join(h.storageDir, 'backups', serverHash));
    await store.save('notes.txt', Buffer.from('backup-body'), { reason: 'upload', time: Date.now() - 60_000 });

    const localFile = join(h.dir, 'notes.txt');
    await writeFile(localFile, 'current-local');

    // First try while editor is dirty -> warns and does not overwrite
    ws.textDocuments = [{ uri: vscode.Uri.file(localFile), isDirty: true }];
    vi.spyOn(win, 'showQuickPick')
      .mockImplementationOnce(async (items: any) => items[0]) // file picker
      .mockImplementationOnce(async (items: any) => items[0]); // version picker
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('กู้คืนเฉพาะในเครื่อง');

    await h.commands.get('teamSftp.restoreBackup')!();
    expect(await readFile(localFile, 'utf8')).toBe('current-local');
    expect(win.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('ยังไม่ได้ save'));

    // Clean editor -> writes local file without calling forceUpload
    ws.textDocuments = [];
    vi.spyOn(win, 'showQuickPick')
      .mockImplementationOnce(async (items: any) => items[0])
      .mockImplementationOnce(async (items: any) => items[0]);
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('กู้คืนเฉพาะในเครื่อง');

    await h.commands.get('teamSftp.restoreBackup')!();
    expect(await readFile(localFile, 'utf8')).toBe('backup-body');
    expect(transfer.forceUpload).not.toHaveBeenCalled();
    expect(h.output.lines.some(l => l.includes('RESTORE LOCAL notes.txt'))).toBe(true);
  });
});

describe('copyRemotePath, showLog, and testConnection', () => {
  it('copyRemotePath copies POSIX remote path for Remote Explorer items and active editor, rejecting traversal', async () => {
    const h = await setupWorkspace({ host: 'example.com', username: 'alice', remotePath: '/var/www/html', user: 'alice' });

    await h.commands.get('teamSftp.copyRemotePath')!({ rel: 'app/index.php', isDir: false });
    expect(env.clipboard._text).toBe('/var/www/html/app/index.php');

    await h.commands.get('teamSftp.copyRemotePath')!({ rel: 'app/views', isDir: true });
    expect(env.clipboard._text).toBe('/var/www/html/app/views');

    const activeFile = join(h.dir, 'style.css');
    win.activeTextEditor = { document: { uri: vscode.Uri.file(activeFile), isDirty: false, save: vi.fn() } };
    await h.commands.get('teamSftp.copyRemotePath')!();
    expect(env.clipboard._text).toBe('/var/www/html/style.css');

    // Traversal rejected
    await h.commands.get('teamSftp.copyRemotePath')!({ rel: '../etc/passwd', isDir: false });
    expect(win.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('อยู่นอกโปรเจกต์'));
    expect(env.clipboard._text).toBe('/var/www/html/style.css');
  });

  it('showLog reveals the Team SFTP Output Channel', async () => {
    const h = await setupWorkspace();
    expect(h.output.name).toBe('Team SFTP');
    await h.commands.get('teamSftp.showLog')!();
    expect(h.output.show).toHaveBeenCalledWith(true);
  });

  it('testConnection measures RTT, logs diagnostics to Output Channel, and opens log when clicking ดู Log', async () => {
    nextRemoteImpl = {
      list: vi.fn(async () => [
        { rel: 'index.php', isDir: false, stat: { mtime: 1, size: 10 } },
        { rel: 'assets', isDir: true, stat: { mtime: 1, size: 0 } },
      ]),
    };
    const h = await setupWorkspace({ host: 'srv.example.com', port: 2222, username: 'bob', remotePath: '/srv/app', user: 'bob' });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValueOnce('ดู Log');

    await h.commands.get('teamSftp.testConnection')!();
    expect(remoteInstances[0].list).toHaveBeenCalledWith('', { needStat: false, checkDir: true });
    expect(h.output.lines.some(l => /^\[\d{2}:\d{2}:\d{2}\] TEST CONNECTION OK SFTP bob@srv\.example\.com:2222\/srv\/app · \d+ms · 2 รายการ$/.test(l))).toBe(true);
    expect(win.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('เชื่อมต่อสำเร็จ'), 'ดู Log');
    expect(h.output.show).toHaveBeenCalledWith(true);
  });

  it('reconnect resets active connection, logs RECONNECT, and refreshes status', async () => {
    const h = await setupWorkspace();
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);

    await h.commands.get('teamSftp.reconnect')!();
    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.output.lines.some(l => l.includes('RECONNECT'))).toBe(true);
    expect(win.setStatusBarMessage).toHaveBeenCalledWith(expect.stringContaining('รีเซ็ตการเชื่อมต่อ'), 3000);
  });

  it('right-click download does not trigger unnecessary Remote Explorer refresh', async () => {
    const h = await setupWorkspace();
    const refreshSpy = vi.fn();
    h.tree.onDidChangeTreeData(refreshSpy);

    const file = join(h.dir, 'index.php');
    await writeFile(file, 'local');
    await h.commands.get('teamSftp.download')!(vscode.Uri.file(file));

    expect(ui.downloadFlow).toHaveBeenCalledWith(expect.anything(), 'index.php', vscode.Uri.file(file));
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it('syncFolder and downloadFolder forward isCancelled callback to buildPlan and walkRemote', async () => {
    const h = await setupWorkspace();
    vi.spyOn(win, 'withProgress').mockImplementation(async (_opts: any, task: any) => {
      const token = { isCancellationRequested: true };
      return task({ report() {} }, token);
    });

    await h.commands.get('teamSftp.syncFolder')!();
    const buildPlanCancel = vi.mocked(sync.buildPlan).mock.calls.at(-1)?.[4];
    expect(typeof buildPlanCancel).toBe('function');
    expect(buildPlanCancel?.()).toBe(true);

    await h.commands.get('teamSftp.downloadFolder')!();
    const walkCancel = vi.mocked(sync.walkRemote).mock.calls.at(-1)?.[5];
    expect(typeof walkCancel).toBe('function');
    expect(walkCancel?.()).toBe(true);
  });
});
