import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { RemoteEntry } from './remote';
import type { App } from './ui';

export type AppRunner = <T>(fn: (a: App) => Promise<T>) => Promise<T | undefined>;

const NO_STAT = { mtime: 0, size: 0 };
const byDirThenName = (x: RemoteEntry, y: RemoteEntry) => Number(y.isDir) - Number(x.isDir) || x.rel.localeCompare(y.rel);

/** ลูกของ dir จากรายการไฟล์ที่ผ่าน filter: โฟลเดอร์ที่มีไฟล์ตรงอยู่ข้างใน + ไฟล์ที่ตรงในระดับนี้ */
export function filterChildren(files: readonly string[], dir: string): RemoteEntry[] {
  const prefix = dir ? `${dir}/` : '';
  const dirs = new Set<string>();
  const out: RemoteEntry[] = [];
  for (const rel of files) {
    if (!rel.startsWith(prefix)) continue;
    const slash = rel.indexOf('/', prefix.length);
    if (slash < 0) out.push({ rel, isDir: false, stat: NO_STAT });
    else dirs.add(rel.slice(0, slash));
  }
  for (const rel of dirs) out.push({ rel, isDir: true, stat: NO_STAT });
  return out.sort(byDirThenName);
}

export class RemoteTree implements vscode.TreeDataProvider<RemoteEntry>, vscode.Disposable {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private filter?: string[];
  private filterKey?: string;
  private filterGen = 0;

  constructor(
    private run: AppRunner,
    private isActive: () => Promise<boolean> | boolean = () => true,
  ) {}

  refresh() {
    this.changed.fire();
  }

  /** แสดงเฉพาะไฟล์เหล่านี้ (ไม่ยิงเซิร์ฟเวอร์) undefined = กลับไปอ่าน tree จากเซิร์ฟเวอร์ตามปกติ */
  setFilter(files: readonly string[] | undefined) {
    const key = files?.join('\n');
    if (key === this.filterKey) return;
    this.filterKey = key;
    this.filter = files && [...files];
    this.filterGen++;
    this.changed.fire();
  }

  dispose() {
    this.changed.dispose();
  }

  getTreeItem(e: RemoteEntry): vscode.TreeItem {
    const filtering = this.filter !== undefined;
    const item = new vscode.TreeItem(
      posix.basename(e.rel),
      !e.isDir
        ? vscode.TreeItemCollapsibleState.None
        : filtering
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
    );
    // id ใหม่ทุกครั้งที่ filter เปลี่ยน: VS Code จำสถานะพับ/กางตาม id ถ้าใช้ id เดิม โฟลเดอร์ที่เคยพับจะไม่กางให้เห็นผล
    if (filtering) item.id = `filter${this.filterGen}:${e.rel}`;
    item.contextValue = e.isDir ? 'dir' : 'file';
    item.resourceUri = vscode.Uri.from({ scheme: 'team-sftp', path: `/${e.rel}` }); // ให้ได้ไอคอนตามชนิดไฟล์
    if (!e.isDir) item.command = { command: 'teamSftp.openRemote', title: 'เปิด', arguments: [e.rel] };
    return item;
  }

  async getChildren(e?: RemoteEntry): Promise<RemoteEntry[]> {
    if (!(await this.isActive())) return [];
    if (this.filter) return filterChildren(this.filter, e?.rel ?? '');
    const items = await this.run(async a =>
      (await a.ctx.remote.list(e?.rel ?? '', { needStat: false }))
        .filter(x => !a.ignored(x.rel))
        .sort(byDirThenName),
    );
    return items ?? [];
  }
}
