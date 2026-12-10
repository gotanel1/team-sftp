import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import * as ui from '../../src/ui';
import * as transfer from '../../src/transfer';
import * as sync from '../../src/sync';
import { Watcher } from '../../src/watcher';
import { activate, trustOnFirstUse } from '../../src/extension';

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
  fetchRemote: vi.fn(async () => ({ stat: { mtime: 1, size: 4 }, data: Buffer.from('data') })),
}));

vi.mock('../../src/sync', async orig => ({
  ...(await orig<typeof sync>()),
  buildPlan: vi.fn(async () => ({ upload: [], download: [], conflict: [], deleted: [], skip: [] })),
  walkRemote: vi.fn(async () => new Map()),
}));

const ws = vscode.workspace as any;
const win = vscode.window as any;
const cmds = vscode.commands as any;
const events = (vscode as any)._events;

interface Harness {
  dir: string;
  storageDir: string;
  context: any;
  commands: Map<string, (...args: any[]) => any>;
  status: any;
  tree: any;
  cfgWatcher: any;
  diffProviders: Map<string, vscode.TextDocumentContentProvider>;
  secrets: Map<string, string>;
  globalState: Map<string, unknown>;
  workspaceState: Map<string, unknown>;
  executed: unknown[][];
  dispose(): void;
}

const harnesses: Harness[] = [];

async function setupWorkspace(cfg?: Record<string, unknown> | null): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'team-sftp-ext-'));
  const storageDir = await mkdtemp(join(tmpdir(), 'team-sftp-store-'));
  if (cfg !== null) {
    await mkdir(join(dir, '.vscode'), { recursive: true });
    await writeFile(
      join(dir, '.vscode', 'sftp.json'),
      JSON.stringify(cfg ?? { host: 'example.com', port: 22, username: 'alice', remotePath: '/var/www', uploadOnSave: true, user: 'alice' }),
    );
  }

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

  let statusItem: any;
  let treeProvider: any;
  let cfgWatcher: any;

  vi.spyOn(win, 'createStatusBarItem').mockImplementation(() => {
    statusItem = {
      text: '',
      tooltip: undefined as string | undefined,
      command: undefined as string | undefined,
      visible: false,
      show() { this.visible = true; },
      hide() { this.visible = false; },
      dispose() { this.visible = false; },
    };
    return statusItem;
  });
  vi.spyOn(win, 'registerTreeDataProvider').mockImplementation((...args: any[]) => {
    treeProvider = args[1];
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
    storageDir,
    context,
    commands: commandsMap,
    status: statusItem,
    tree: treeProvider,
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
  vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 1, size: 4 }, data: Buffer.from('data') });
  vi.mocked(sync.buildPlan).mockResolvedValue({ upload: [], download: [], conflict: [], deleted: [], skip: [] });
  vi.mocked(sync.walkRemote).mockResolvedValue(new Map());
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
    await rm(h.dir, { recursive: true, force: true });
    await rm(h.storageDir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('package.json contributions', () => {
  it('declares viewsWelcome for teamSftp.remote when !teamSftp.active and teamSftp.forgetPassword command', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.contributes.commands).toEqual(
      expect.arrayContaining([expect.objectContaining({ command: 'teamSftp.forgetPassword', title: 'Team SFTP: Forget Password' })]),
    );
    expect(pkg.contributes.viewsWelcome).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          view: 'teamSftp.remote',
          when: '!teamSftp.active',
          contents: expect.stringContaining('[สร้าง sftp.json](command:teamSftp.config)'),
        }),
      ]),
    );
  });
});

describe('Req 1: onDidSaveTextDocument, teamSftp.active, and sftp.json watcher', () => {
  it('sets teamSftp.active=false when sftp.json is missing and does not prompt password or error on save', async () => {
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

  it('resets app and does not upload when saving .vscode/sftp.json', async () => {
    const h = await setupWorkspace();
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);
    expect(h.status.visible).toBe(true);

    events.saveDoc.fire({ uri: vscode.Uri.file(join(h.dir, '.vscode', 'sftp.json')) });
    await flush();

    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.status.visible).toBe(false);
    expect(ui.uploadFlow).not.toHaveBeenCalled();
  });

  it('updates teamSftp.active and resets app on external sftp.json create/change/delete', async () => {
    const h = await setupWorkspace();
    const watcherReset = vi.spyOn(Watcher.prototype, 'reset');
    await h.tree.getChildren();
    expect(remoteInstances).toHaveLength(1);
    expect(h.status.visible).toBe(true);

    h.cfgWatcher._delete.fire(vscode.Uri.file(join(h.dir, '.vscode', 'sftp.json')));
    expect(h.executed).toContainEqual(['setContext', 'teamSftp.active', false]);
    expect(remoteInstances[0].end).toHaveBeenCalledOnce();
    expect(h.status.visible).toBe(false);
    expect(h.status.text).toBe('');
    expect(watcherReset).toHaveBeenCalled();

    // Remote Explorer returns [] cleanly when inactive
    await expect(h.tree.getChildren()).resolves.toEqual([]);
    expect(remoteInstances).toHaveLength(1);

    h.cfgWatcher._create.fire(vscode.Uri.file(join(h.dir, '.vscode', 'sftp.json')));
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
    h1.cfgWatcher._change.fire(vscode.Uri.file(join(h1.dir, '.vscode', 'sftp.json')));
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

  it('search awaits workspaceState.update before reload, does not mutate cached array, and skips unreadable subdirs', async () => {
    const h = await setupWorkspace();
    const cachedFiles = ['a.txt', 'node_modules/x.js'];
    const key = 'teamSftp.search:example.com:22:/var/www';
    h.workspaceState.set(key, { files: cachedFiles, at: 1000 });

    const createdQps: any[] = [];
    vi.spyOn(win, 'createQuickPick').mockImplementation(() => {
      const accept = new vscode.EventEmitter<void>();
      const hide = new vscode.EventEmitter<void>();
      const qp: any = {
        items: [],
        selectedItems: [],
        title: '',
        placeholder: '',
        matchOnDescription: false,
        busy: false,
        visible: false,
        onDidAccept: accept.event,
        onDidHide: hide.event,
        _accept: accept,
        _hide: hide,
        show() { this.visible = true; },
        hide() { if (!this.visible) return; this.visible = false; hide.fire(); },
        dispose() { accept.dispose(); hide.dispose(); },
      };
      createdQps.push(qp);
      return qp;
    });

    const eventsOrder: string[] = [];
    h.context.workspaceState.update.mockImplementation(async (k: string, v: unknown) => {
      await new Promise(r => setTimeout(r, 10));
      if (v === undefined) h.workspaceState.delete(k);
      else h.workspaceState.set(k, v);
      eventsOrder.push(`update:${v === undefined ? 'clear' : 'set'}`);
    });
    vi.spyOn(cmds, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
      h.executed.push(args);
      if (args[0] === 'teamSftp.search') eventsOrder.push('re-search');
      return undefined;
    });

    await h.commands.get('teamSftp.search')!();
    // Original cached array must NOT be mutated in place
    expect(cachedFiles).toEqual(['a.txt', 'node_modules/x.js']);
    const qp1 = createdQps[0];
    qp1.selectedItems = [qp1.items[0]]; // reload item
    qp1._accept.fire();

    await vi.waitFor(() => {
      expect(eventsOrder).toEqual(['update:clear', 're-search']);
    });

    // Now test fresh search with an unreadable subdirectory
    remoteInstances[0].list.mockImplementation(async (dir: string) => {
      if (dir === '') {
        return [
          { rel: 'ok.txt', isDir: false, stat: { mtime: 1, size: 1 } },
          { rel: 'secret-dir', isDir: true, stat: { mtime: 1, size: 0 } },
        ];
      }
      throw new Error('Permission denied');
    });

    await h.commands.get('teamSftp.search')!();
    const qp2 = createdQps[1];
    expect(qp2.title).toContain('ข้าม 1 โฟลเดอร์ที่อ่านไม่ได้');
    expect(qp2.items.map((i: any) => i.description)).toContain('ok.txt');
    expect(win.showErrorMessage).not.toHaveBeenCalled();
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
  });
});
