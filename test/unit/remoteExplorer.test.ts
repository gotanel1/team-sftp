import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { AppRunner, RemoteTree } from '../../src/remoteExplorer';
import type { RemoteEntry } from '../../src/remote';
import type { App } from '../../src/ui';

function makeApp(entries: RemoteEntry[], ignored: (rel: string) => boolean = () => false) {
  return {
    ctx: { remote: { list: vi.fn(async () => entries) } },
    ignored,
  } as unknown as App & { ctx: { remote: { list: ReturnType<typeof vi.fn> } } };
}

describe('RemoteTree', () => {
  it('returns empty array without calling runner when workspace is inactive', async () => {
    const run = vi.fn();
    const tree = new RemoteTree(run, async () => false);
    await expect(tree.getChildren()).resolves.toEqual([]);
    expect(run).not.toHaveBeenCalled();
    tree.dispose();
  });

  it('routes getChildren through runner, filters ignored entries, and sorts dirs before files', async () => {
    const app = makeApp(
      [
        { rel: 'z.txt', isDir: false, stat: { mtime: 1, size: 1 } },
        { rel: 'node_modules', isDir: true, stat: { mtime: 1, size: 0 } },
        { rel: 'b-dir', isDir: true, stat: { mtime: 1, size: 0 } },
        { rel: 'a.txt', isDir: false, stat: { mtime: 1, size: 1 } },
        { rel: 'a-dir', isDir: true, stat: { mtime: 1, size: 0 } },
      ],
      rel => rel === 'node_modules',
    );
    const runSpy = vi.fn();
    const run: AppRunner = async fn => { runSpy(); return fn(app); };
    const tree = new RemoteTree(run, () => true);

    const children = await tree.getChildren();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(app.ctx.remote.list).toHaveBeenCalledWith('', { needStat: false });
    expect(children.map(c => c.rel)).toEqual(['a-dir', 'b-dir', 'a.txt', 'z.txt']);
    tree.dispose();
  });

  it('returns empty array cleanly when runner handles an error and resolves undefined', async () => {
    const onError = vi.fn();
    const run: AppRunner = async fn => {
      try {
        const badApp = {
          ctx: { remote: { list: vi.fn(async () => { throw Object.assign(new Error('Login incorrect'), { code: 530 }); }) } },
          ignored: () => false,
        } as unknown as App;
        return await fn(badApp);
      } catch (e) {
        onError(e);
        return undefined;
      }
    };
    const tree = new RemoteTree(run, () => true);

    await expect(tree.getChildren()).resolves.toEqual([]);
    expect(onError).toHaveBeenCalledOnce();
    tree.dispose();
  });

  it('files open on click, folders navigate on click and never expand', () => {
    const tree = new RemoteTree(vi.fn());
    const fileItem = tree.getTreeItem({ rel: 'src/index.ts', isDir: false, stat: { mtime: 1, size: 10 } });
    expect(fileItem.label).toBe('index.ts');
    expect(fileItem.contextValue).toBe('file');
    expect(fileItem.collapsibleState).toBe(vscode.TreeItemCollapsibleState.None);
    expect(fileItem.resourceUri?.scheme).toBe('team-sftp');
    expect(fileItem.resourceUri?.path).toBe('/src/index.ts');
    expect(fileItem.command).toEqual({ command: 'teamSftp.openRemote', title: 'เปิด', arguments: ['src/index.ts'] });

    const dirItem = tree.getTreeItem({ rel: 'src/sub', isDir: true, stat: { mtime: 1, size: 0 } });
    expect(dirItem.label).toBe('sub');
    expect(dirItem.contextValue).toBe('dir');
    expect(dirItem.collapsibleState).toBe(vscode.TreeItemCollapsibleState.None);
    expect(dirItem.command).toEqual({ command: 'teamSftp.openFolder', title: 'เข้าโฟลเดอร์', arguments: ['src/sub'] });
    tree.dispose();
  });

  it('fires onDidChangeTreeData on refresh()', () => {
    const tree = new RemoteTree(vi.fn());
    const listener = vi.fn();
    tree.onDidChangeTreeData(listener);
    tree.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
    tree.dispose();
  });

  it('shows one folder at a time with a ".." row, which stays even when the folder cannot be read', async () => {
    const app = makeApp([{ rel: 'a/b/x.txt', isDir: false, stat: { mtime: 1, size: 1 } }]);
    let ok = true;
    const tree = new RemoteTree(async fn => (ok ? fn(app) : undefined));
    tree.open('a/b');
    const rows = await tree.getChildren();
    expect(app.ctx.remote.list).toHaveBeenCalledWith('a/b', { needStat: false });
    expect(rows.map(e => e.rel)).toEqual(['a', 'a/b/x.txt']);
    const up = tree.getTreeItem(rows[0]);
    expect(up).toMatchObject({ label: '..', contextValue: 'up', command: { command: 'teamSftp.openFolder', arguments: ['a'] } });

    ok = false;
    tree.refresh();
    expect((await tree.getChildren()).map(e => e.rel)).toEqual(['a']);
    tree.dispose();
  });

  it('a slow folder that was left before it loaded never replaces the one opened after it', async () => {
    let releaseSlow!: () => void;
    const list = vi.fn(async (dir: string) => {
      if (dir === 'slow') await new Promise<void>(res => { releaseSlow = res; });
      return [{ rel: `${dir}/x.txt`, isDir: false, stat: { mtime: 1, size: 1 } }];
    });
    const tree = new RemoteTree(async fn => fn({ ctx: { remote: { list } }, ignored: () => false } as unknown as App));
    tree.open('slow');
    const first = tree.getChildren();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    tree.open('fast');
    const second = tree.getChildren();
    expect((await second).map(e => e.rel)).toEqual(['', 'fast/x.txt']);
    releaseSlow();
    expect((await first).map(e => e.rel)).toEqual(['', 'fast/x.txt']);
    expect(list).toHaveBeenCalledTimes(2);
    tree.dispose();
  });
});
