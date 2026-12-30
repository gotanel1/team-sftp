import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { sha1 } from '../../src/conflict';
import * as meta from '../../src/meta';
import * as ui from '../../src/ui';
import { Watcher } from '../../src/watcher';

vi.mock('../../src/meta', async orig => ({ ...(await orig<typeof meta>()), readMeta: vi.fn() }));
vi.mock('../../src/ui', async orig => ({
  ...(await orig<typeof ui>()),
  downloadFlow: vi.fn(async () => {}),
  showDiff: vi.fn(async () => {}),
}));

const ws = vscode.workspace as any;
const win = vscode.window as any;
const events = (vscode as any)._events;

const ROOT = '/proj';
const uriOf = (rel: string) => vscode.Uri.file(`${ROOT}/${rel}`);
const relOf = (uri: vscode.Uri) => {
  if (uri.scheme !== 'file') return undefined;
  const p = uri.fsPath.replace(/\\/g, '/');
  return p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : undefined;
};

function makeApp(overrides?: {
  base?: { mtime: number; size: number; hash: string };
  stat?: { mtime: number; size: number };
  content?: Buffer;
}) {
  const base = overrides?.base ?? { mtime: 100, size: 5, hash: sha1(Buffer.from('hello')) };
  const bases = {
    get: vi.fn(async () => base),
    set: vi.fn(async () => {}),
    content: vi.fn(async () => Buffer.from('hello')),
  };
  const remote = {
    stat: vi.fn(async () => overrides?.stat ?? { mtime: 100, size: 5 }),
    get: vi.fn(async () => overrides?.content ?? Buffer.from('hello')),
    list: vi.fn(async () => []),
    putAtomic: vi.fn(),
    writeFile: vi.fn(),
    end: vi.fn(async () => {}),
  };
  const a = {
    cfg: { host: 'h', port: 22, username: 'u', remotePath: '/r', protocol: 'sftp', secure: true, uploadOnSave: true, ignore: [] },
    ctx: { bases, remote, user: 'me' },
    root: ROOT,
    storageDir: '/tmp',
    secretKey: 'k',
    pending: new Set<string>(),
    changed: new Set<string>(),
    unsent: new Set<string>(),
    ignored: () => false,
    refreshStatus: vi.fn(),
  } as unknown as ui.App & { ctx: { bases: typeof bases; remote: typeof remote } };
  return a;
}

let watcher: Watcher | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  ws.textDocuments = [];
  win.tabGroups = { all: [] };
  vi.mocked(meta.readMeta).mockResolvedValue(undefined);
  vi.mocked(ui.downloadFlow).mockResolvedValue(undefined);
  vi.mocked(ui.showDiff).mockResolvedValue(undefined);
  vi.spyOn(win, 'showInformationMessage').mockResolvedValue(undefined);
  vi.spyOn(win, 'showErrorMessage').mockResolvedValue(undefined);
});

afterEach(() => {
  watcher?.dispose();
  watcher = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('Watcher', () => {
  it('polls only open file tabs from tabGroups and ignores stale textDocuments and non-file tabs', async () => {
    const a = makeApp();
    const openA = uriOf('open.txt');
    const closedB = uriOf('closed.txt');
    const diffTab = vscode.Uri.from({ scheme: 'team-sftp-diff', path: '/open.txt' });
    ws.textDocuments = [{ uri: openA, isDirty: false }, { uri: closedB, isDirty: false }];
    win.tabGroups = {
      all: [
        { tabs: [{ input: { uri: openA } }, { input: { uri: diffTab } }, { input: {} }] },
        { tabs: [{ input: { uri: openA } }] }, // duplicate in second split group
      ],
    };

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(1);
    expect(a.ctx.remote.stat).toHaveBeenCalledWith('open.txt');
  });

  it('falls back to workspace.textDocuments when tabGroups is unavailable', async () => {
    const a = makeApp();
    win.tabGroups = undefined;
    ws.textDocuments = [
      { uri: uriOf('a.txt'), isDirty: false },
      { uri: vscode.Uri.from({ scheme: 'untitled', path: 'Untitled-1' }), isDirty: false },
    ];

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(1);
    expect(a.ctx.remote.stat).toHaveBeenCalledWith('a.txt');
  });

  it('does not reconnect by itself when that would open a prompt (2FA code, declined fingerprint)', async () => {
    const a = makeApp();
    (a.ctx.remote as any).asksUser = true;
    win.tabGroups = { all: [{ tabs: [{ input: { uri: uriOf('a.php') } }] }] };
    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.ctx.remote.stat).not.toHaveBeenCalled();
    (a.ctx.remote as any).asksUser = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(1);
  });

  it('checks stat against base first without calling readMeta or remote.get when unchanged', async () => {
    const a = makeApp({
      base: { mtime: 100, size: 5, hash: sha1(Buffer.from('hello')) },
      stat: { mtime: 100, size: 5 },
    });
    win.tabGroups = { all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }] }] };

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledWith('a.txt');
    expect(meta.readMeta).not.toHaveBeenCalled();
    expect(a.ctx.remote.get).not.toHaveBeenCalled();
    expect(a.changed.size).toBe(0);
  });

  it('fetches content and meta only when stat changed, notifies once, and reset() allows re-notifying', async () => {
    const theirs = Buffer.from('remote-edit');
    const a = makeApp({
      base: { mtime: 100, size: 5, hash: sha1(Buffer.from('hello')) },
      stat: { mtime: 200, size: theirs.length },
      content: theirs,
    });
    vi.mocked(meta.readMeta).mockResolvedValue({ hash: sha1(theirs), user: 'bob', time: Date.now() });
    win.tabGroups = { all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }] }] };

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.get).toHaveBeenCalledTimes(1);
    expect(meta.readMeta).toHaveBeenCalledTimes(1);
    expect(a.changed.has('a.txt')).toBe(true);
    expect(a.refreshStatus).toHaveBeenCalled();
    expect(win.showInformationMessage).toHaveBeenCalledWith(
      expect.stringContaining('a.txt ถูกแก้บนเซิร์ฟเวอร์โดย bob'),
      'ดู diff',
      'ดาวน์โหลด',
      'ไม่สนใจ',
    );

    // Second poll with same stat skips remote.get and readMeta
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.ctx.remote.get).toHaveBeenCalledTimes(1);
    expect(meta.readMeta).toHaveBeenCalledTimes(1);
    expect(win.showInformationMessage).toHaveBeenCalledTimes(1);

    // After reset(), notified cache is cleared so next poll notifies again
    watcher.reset();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.ctx.remote.get).toHaveBeenCalledTimes(2);
    expect(win.showInformationMessage).toHaveBeenCalledTimes(2);
  });

  it('updates base silently when stat changed but content hash matches base', async () => {
    const same = Buffer.from('hello');
    const a = makeApp({
      base: { mtime: 100, size: 5, hash: sha1(same) },
      stat: { mtime: 200, size: 5 },
      content: same,
    });
    win.tabGroups = { all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }] }] };

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.bases.set).toHaveBeenCalledWith('a.txt', { mtime: 200, size: 5 }, same);
    expect(meta.readMeta).not.toHaveBeenCalled();
    expect(a.changed.size).toBe(0);
    expect(win.showInformationMessage).not.toHaveBeenCalled();
  });

  it('removes file from a.changed and refreshes status when user clicks ไม่สนใจ', async () => {
    const theirs = Buffer.from('remote-edit');
    const a = makeApp({
      base: { mtime: 100, size: 5, hash: sha1(Buffer.from('hello')) },
      stat: { mtime: 200, size: theirs.length },
      content: theirs,
    });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValue('ไม่สนใจ');

    watcher = new Watcher(() => a, relOf, uriOf);
    events.openDoc.fire({ uri: uriOf('a.txt') });
    await vi.advanceTimersByTimeAsync(0);

    expect(a.changed.has('a.txt')).toBe(false);
    expect(a.refreshStatus).toHaveBeenCalledTimes(2);
  });

  it('calls downloadFlow directly without holding serial lock when user clicks ดาวน์โหลด', async () => {
    const theirs = Buffer.from('remote-edit');
    const a = makeApp({
      base: { mtime: 100, size: 5, hash: sha1(Buffer.from('hello')) },
      stat: { mtime: 200, size: theirs.length },
      content: theirs,
    });
    let busyDuringDownload: boolean | undefined;
    vi.mocked(ui.downloadFlow).mockImplementation(async (_app, rel) => {
      busyDuringDownload = ui.busy(rel);
    });
    vi.spyOn(win, 'showInformationMessage').mockResolvedValue('ดาวน์โหลด');

    watcher = new Watcher(() => a, relOf, uriOf);
    events.openDoc.fire({ uri: uriOf('a.txt') });
    await vi.advanceTimersByTimeAsync(0);

    expect(ui.downloadFlow).toHaveBeenCalledWith(a, 'a.txt', uriOf('a.txt'));
    expect(busyDuringDownload).toBe(false);
  });

  it('stops iterating remaining tabs when disposed during checkAll', async () => {
    const a = makeApp();
    win.tabGroups = {
      all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }, { input: { uri: uriOf('b.txt') } }] }],
    };
    a.ctx.remote.stat.mockImplementation(async () => {
      watcher?.dispose();
      return { mtime: 100, size: 5 };
    });

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(1);
    expect(a.ctx.remote.stat).toHaveBeenCalledWith('a.txt');
  });

  it('aborts remaining tabs in checkAll immediately on retryable connection/timeout error', async () => {
    const a = makeApp();
    win.tabGroups = {
      all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }, { input: { uri: uriOf('b.txt') } }, { input: { uri: uriOf('c.txt') } }] }],
    };
    a.ctx.remote.stat.mockRejectedValue(Object.assign(new Error('Timeout (SFTP operation)'), { code: 'ETIMEDOUT' }));

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(1);
    expect(a.ctx.remote.stat).toHaveBeenCalledWith('a.txt');
  });

  it('continues checking remaining tabs when a single file hits a non-retryable error', async () => {
    const a = makeApp();
    win.tabGroups = {
      all: [{ tabs: [{ input: { uri: uriOf('a.txt') } }, { input: { uri: uriOf('b.txt') } }] }],
    };
    a.ctx.remote.stat
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce({ mtime: 100, size: 5 });

    watcher = new Watcher(() => a, relOf, uriOf);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(a.ctx.remote.stat).toHaveBeenCalledTimes(2);
    expect(a.ctx.remote.stat).toHaveBeenNthCalledWith(1, 'a.txt');
    expect(a.ctx.remote.stat).toHaveBeenNthCalledWith(2, 'b.txt');
  });
});
