import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { RemoteEntry } from './remote';
import type { App } from './ui';

export type AppRunner = <T>(fn: (a: App) => Promise<T>) => Promise<T | undefined>;

export class RemoteTree implements vscode.TreeDataProvider<RemoteEntry>, vscode.Disposable {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private run: AppRunner,
    private isActive: () => Promise<boolean> | boolean = () => true,
  ) {}

  refresh() {
    this.changed.fire();
  }

  dispose() {
    this.changed.dispose();
  }

  getTreeItem(e: RemoteEntry): vscode.TreeItem {
    const item = new vscode.TreeItem(
      posix.basename(e.rel),
      e.isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    item.contextValue = e.isDir ? 'dir' : 'file';
    item.resourceUri = vscode.Uri.from({ scheme: 'team-sftp', path: `/${e.rel}` }); // ให้ได้ไอคอนตามชนิดไฟล์
    if (!e.isDir) item.command = { command: 'teamSftp.openRemote', title: 'เปิด', arguments: [e.rel] };
    return item;
  }

  async getChildren(e?: RemoteEntry): Promise<RemoteEntry[]> {
    if (!(await this.isActive())) return [];
    const items = await this.run(async a =>
      (await a.ctx.remote.list(e?.rel ?? '', { needStat: false }))
        .filter(x => !a.ignored(x.rel))
        .sort((x, y) => Number(y.isDir) - Number(x.isDir) || x.rel.localeCompare(y.rel)),
    );
    return items ?? [];
  }
}
