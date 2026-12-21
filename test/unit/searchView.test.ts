import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { RemoteSearchView, filterSearchFiles } from '../../src/searchView';
import type { Config } from '../../src/config';
import type { RemoteEntry } from '../../src/remote';
import type { AppRunner } from '../../src/remoteExplorer';
import type { App } from '../../src/ui';

function makeHarness(listImpl: (dir: string) => Promise<RemoteEntry[]>, opts?: { failRun?: boolean; ignored?: (rel: string) => boolean }) {
  const cfg: Config = {
    protocol: 'sftp',
    secure: true,
    host: 'example.com',
    port: 22,
    username: 'alice',
    remotePath: '/var/www',
    uploadOnSave: true,
    confirmUpload: false,
    danger: false,
    ignore: [],
  };
  const ignored = opts?.ignored ?? (() => false);
  const wsMap = new Map<string, unknown>();
  const context = {
    workspaceState: {
      get: <T>(k: string) => wsMap.get(k) as T | undefined,
      update: vi.fn(async (k: string, v: unknown) => {
        if (v === undefined) wsMap.delete(k);
        else wsMap.set(k, v);
      }),
    },
  } as unknown as vscode.ExtensionContext;
  const list = vi.fn(listImpl);
  const app = { cfg, ctx: { remote: { list } }, ignored } as unknown as App;
  const runSpy = vi.fn();
  const run: AppRunner = async fn => {
    runSpy();
    if (opts?.failRun) return undefined;
    return fn(app);
  };

  const filters: (string[] | undefined)[] = [];
  const view = new RemoteSearchView({
    context,
    run,
    getCachedConfig: async () => ({ cfg, ignored }),
    relOf: u => u.path.replace(/^\/root\//, ''),
    uriOf: rel => vscode.Uri.from({ scheme: 'file', path: `/root/${rel}` }),
    ignoredMessage: rel => `${rel} ignored`,
    onFilter: files => filters.push(files),
  });

  const receive = new vscode.EventEmitter<unknown>();
  const disposeEvt = new vscode.EventEmitter<void>();
  const posted: any[] = [];
  const webviewView: any = {
    webview: {
      options: {},
      html: '',
      postMessage: vi.fn(async (msg: unknown) => { posted.push(msg); return true; }),
      onDidReceiveMessage: receive.event,
    },
    onDidDispose: disposeEvt.event,
  };
  view.resolveWebviewView(webviewView);

  return {
    view,
    wsMap,
    list,
    run: runSpy,
    posted,
    webviewView,
    send: (msg: unknown) => receive.fire(msg),
    filters,
    lastState: () => [...posted].reverse().find(m => m.type === 'state')?.state,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('filterSearchFiles', () => {
  const sample = ['index-old/readme.txt', 'src/index.ts', 'app/themes/header.php', 'index.ts', 'src/index-helper.ts'];

  it('ranks exact filename, prefix filename, basename match, then full-path match and supports multi-token & backslashes', () => {
    expect(filterSearchFiles(sample, 'index.ts').items).toEqual(['index.ts', 'src/index.ts']);
    expect(filterSearchFiles(sample, 'index').items).toEqual([
      'index.ts',
      'src/index.ts',
      'src/index-helper.ts',
      'index-old/readme.txt',
    ]);
    expect(filterSearchFiles(sample, 'themes\\header').items).toEqual(['app/themes/header.php']);
    expect(filterSearchFiles(sample, 'HEADER php').items).toEqual(['app/themes/header.php']);
  });

  it('truncates to limit while reporting totalMatches', () => {
    const res = filterSearchFiles(sample, '', 2);
    expect(res).toEqual({ items: ['index-old/readme.txt', 'src/index.ts'], totalMatches: 5 });
  });
});

describe('RemoteSearchView', () => {
  it('renders strict CSP with nonce and loads cache on ready without touching remote', async () => {
    const h = makeHarness(async () => []);
    const key = 'teamSftp.search:example.com:22:/var/www';
    h.wsMap.set(key, { files: ['app/header.php', 'src/index.ts'], at: 1000 });

    expect(h.webviewView.webview.options).toEqual({ enableScripts: true });
    expect(h.webviewView.webview.html).toMatch(/Content-Security-Policy.*default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-[A-Za-z0-9+/=]+'/);

    h.send({ type: 'ready' });
    await vi.waitFor(() => {
      expect(h.lastState()).toMatchObject({ status: 'ready', items: ['app/header.php', 'src/index.ts'], totalFiles: 2 });
    });
    expect(h.run).not.toHaveBeenCalled();

    // Typing filters locally and clicking an item opens it via teamSftp.openRemote
    const execSpy = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    h.send({ type: 'query', value: 'header' });
    expect(h.lastState()).toMatchObject({ items: ['app/header.php'], totalMatches: 1, totalFiles: 2 });

    h.send({ type: 'open', rel: 'app/header.php' });
    expect(execSpy).toHaveBeenCalledWith('teamSftp.openRemote', 'app/header.php');
    h.view.dispose();
  });

  it('starts scanning when user types while idle and supports stopping mid-scan without caching partial results', async () => {
    let releaseSub!: () => void;
    const h = makeHarness(async dir => {
      if (dir === '') {
        return [
          { rel: 'root.txt', isDir: false, stat: { mtime: 1, size: 1 } },
          { rel: 'slow', isDir: true, stat: { mtime: 1, size: 0 } },
        ];
      }
      await new Promise<void>(r => { releaseSub = r; });
      return [{ rel: 'slow/late.txt', isDir: false, stat: { mtime: 1, size: 1 } }];
    });

    h.send({ type: 'ready' });
    await vi.waitFor(() => expect(h.lastState()?.status).toBe('idle'));

    h.send({ type: 'query', value: 'root' });
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledWith('slow', { needStat: false, checkDir: false }));
    expect(h.lastState()?.status).toBe('scanning');

    h.send({ type: 'stop' });
    releaseSub();
    await vi.waitFor(() => expect(h.lastState()?.status).toBe('ready'));
    expect(h.lastState()?.message).toContain('หยุดแล้ว');
    expect(h.lastState()?.items).toEqual(['root.txt']);
    expect(h.wsMap.size).toBe(0);
    h.view.dispose();
  });

  it('transitions to error state when runner fails instead of staying stuck scanning', async () => {
    const h = makeHarness(async () => [], { failRun: true });
    h.send({ type: 'scan' });
    await vi.waitFor(() => expect(h.lastState()?.status).toBe('error'));
    h.view.dispose();
  });

  it('drives the Remote Explorer filter: matches while typing, nothing filtered when the box is empty', async () => {
    const h = makeHarness(async () => []);
    h.wsMap.set('teamSftp.search:example.com:22:/var/www', { files: ['app/header.php', 'src/index.ts'], at: 1000 });
    h.send({ type: 'ready' });
    await vi.waitFor(() => expect(h.lastState()?.status).toBe('ready'));
    expect(h.filters.at(-1)).toBeUndefined();

    h.send({ type: 'query', value: 'header' });
    expect(h.filters.at(-1)).toEqual(['app/header.php']);
    h.send({ type: 'query', value: 'nomatch' });
    expect(h.filters.at(-1)).toEqual([]);
    h.send({ type: 'query', value: '  ' });
    expect(h.filters.at(-1)).toBeUndefined();

    h.send({ type: 'query', value: 'index' });
    h.view.reset(); // config เปลี่ยน: รายการเก่าใช้ไม่ได้
    expect(h.filters.at(-1)).toBeUndefined();
    h.view.dispose();
  });
});
