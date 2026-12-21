import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { AppRunner, RemoteTree, filterChildren } from '../../src/remoteExplorer';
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

    await tree.getChildren({ rel: 'a-dir', isDir: true, stat: { mtime: 1, size: 0 } });
    expect(app.ctx.remote.list).toHaveBeenCalledWith('a-dir', { needStat: false });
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

  it('creates TreeItems with openRemote command for files and collapsed state for directories', () => {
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
    expect(dirItem.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Collapsed);
    expect(dirItem.command).toBeUndefined();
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

  it('setFilter shows only matching files inside expanded folders without listing the server, and undefined restores it', async () => {
    const app = makeApp([{ rel: 'live.txt', isDir: false, stat: { mtime: 1, size: 1 } }]);
    const run: AppRunner = async fn => fn(app);
    const tree = new RemoteTree(run);
    const listener = vi.fn();
    tree.onDidChangeTreeData(listener);

    tree.setFilter(['src/a/x.ts', 'src/b.ts', 'top.ts']);
    tree.setFilter(['src/a/x.ts', 'src/b.ts', 'top.ts']); // ซ้ำ: ไม่ refresh
    expect(listener).toHaveBeenCalledTimes(1);
    const root = await tree.getChildren();
    expect(root.map(e => [e.rel, e.isDir])).toEqual([['src', true], ['top.ts', false]]);
    expect((await tree.getChildren(root[0])).map(e => e.rel)).toEqual(['src/a', 'src/b.ts']);
    const dirItem = tree.getTreeItem(root[0]) as vscode.TreeItem & { id?: string };
    expect(dirItem.collapsibleState).toBe(vscode.TreeItemCollapsibleState.Expanded);
    expect(dirItem.id).toMatch(/^filter\d+:src$/);
    expect(app.ctx.remote.list).not.toHaveBeenCalled();

    tree.setFilter([]);
    expect(await tree.getChildren()).toEqual([]);

    tree.setFilter(undefined);
    expect((await tree.getChildren()).map(e => e.rel)).toEqual(['live.txt']);
    expect(tree.getTreeItem({ rel: 'd', isDir: true, stat: { mtime: 0, size: 0 } }).collapsibleState).toBe(vscode.TreeItemCollapsibleState.Collapsed);
    tree.dispose();
  });

  it('filterChildren does not treat a sibling with the same prefix as a child', () => {
    expect(filterChildren(['src/x.ts', 'src2/y.ts'], 'src').map(e => e.rel)).toEqual(['src/x.ts']);
  });
});
