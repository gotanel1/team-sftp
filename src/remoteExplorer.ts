import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { RemoteEntry } from './remote';
import type { App } from './ui';

export type AppRunner = <T>(fn: (a: App) => Promise<T>) => Promise<T | undefined>;

const byDirThenName = (x: RemoteEntry, y: RemoteEntry) => Number(y.isDir) - Number(x.isDir) || x.rel.localeCompare(y.rel);

/** โฟลเดอร์ที่ครอบ rel อยู่ ('' = root ของโปรเจกต์) */
const parentOf = (rel: string) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')));

/** up = แถว ".." ที่พากลับไปโฟลเดอร์ชั้นบน (rel) */
type Row = RemoteEntry & { up?: true };

/** แสดงทีละโฟลเดอร์แบบรายการเดียว: คลิกโฟลเดอร์ = เข้าไปข้างใน ช่องค้นหากรองรายการที่อ่านมาแล้ว ไม่ถามเซิร์ฟเวอร์เพิ่ม */
export class RemoteTree implements vscode.TreeDataProvider<Row>, vscode.Disposable {
  private changed = new vscode.EventEmitter<void>();
  private updated = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  /** โฟลเดอร์ คำค้น หรือรายการที่อ่านได้เปลี่ยน */
  readonly onDidUpdate = this.updated.event;

  dir = '';
  query = '';
  /** นับทุกครั้งที่เข้าโฟลเดอร์ ให้ช่องค้นหารู้ว่าต้องล้างคำค้นเดิม */
  visit = 0;
  status: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  items: readonly RemoteEntry[] = [];
  private listing?: Promise<RemoteEntry[] | undefined>;

  constructor(
    private run: AppRunner,
    private isActive: () => Promise<boolean> | boolean = () => true,
  ) {}

  /** อ่านโฟลเดอร์ปัจจุบันจากเซิร์ฟเวอร์ใหม่ */
  refresh() {
    this.listing = undefined;
    this.items = [];
    this.status = 'idle';
    this.fire();
  }

  open(dir: string) {
    this.dir = dir;
    this.query = '';
    this.visit++;
    this.refresh();
  }

  filter(query: string) {
    if (query === this.query) return;
    this.query = query;
    this.fire();
  }

  /** ไฟล์และโฟลเดอร์ในโฟลเดอร์ปัจจุบันที่ชื่อมีทุกคำที่ค้น */
  get matches(): RemoteEntry[] {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.items.filter(e => {
      const name = posix.basename(e.rel).toLowerCase();
      return words.every(w => name.includes(w));
    });
  }

  private fire() {
    this.changed.fire();
    this.updated.fire();
  }

  dispose() {
    this.changed.dispose();
    this.updated.dispose();
  }

  getTreeItem(e: Row): vscode.TreeItem {
    const item = new vscode.TreeItem(e.up ? '..' : posix.basename(e.rel));
    item.contextValue = e.up ? 'up' : e.isDir ? 'dir' : 'file';
    if (e.isDir) {
      // ไม่ใช้ ThemeIcon.Folder: ธีมไอคอนมาตรฐานของ VS Code ไม่มีรูปโฟลเดอร์ จะแยกจากไฟล์ไม่ออก
      item.iconPath = new vscode.ThemeIcon(e.up ? 'arrow-up' : 'file-directory');
      item.tooltip = ''; // คลิกแล้วเมาส์ยังอยู่ที่เดิม: tooltip ของแถวใหม่จะบังรายการข้างล่าง path ดูได้ที่ช่องค้นหา
      item.command = { command: 'teamSftp.openFolder', title: 'เข้าโฟลเดอร์', arguments: [e.rel] };
      return item;
    }
    item.resourceUri = vscode.Uri.from({ scheme: 'team-sftp', path: `/${e.rel}` }); // ให้ได้ไอคอนตามชนิดไฟล์
    item.command = { command: 'teamSftp.openRemote', title: 'เปิด', arguments: [e.rel] };
    return item;
  }

  async getChildren(e?: Row): Promise<Row[]> {
    if (e || !(await this.isActive())) return [];
    let listing, items;
    do {
      listing = this.listing ??= this.load();
      items = await listing;
    } while (listing !== this.listing); // เปลี่ยนโฟลเดอร์หรือ refresh ระหว่างรอ: รอของใหม่แทน
    if (this.status === 'loading') {
      this.items = items ?? [];
      this.status = items ? 'ready' : 'error'; // จำว่าอ่านไม่ได้ด้วย: ไม่งั้นพิมพ์ทีละตัวจะยิงเซิร์ฟเวอร์ซ้ำทุกครั้ง
      this.updated.fire();
    }
    // อ่านไม่ได้หรือค้นไม่เจอก็ยังมีทางกลับ
    return this.dir ? [{ rel: parentOf(this.dir), isDir: true, stat: { mtime: 0, size: 0 }, up: true }, ...this.matches] : this.matches;
  }

  private load() {
    const { dir } = this;
    this.status = 'loading';
    this.updated.fire();
    return this.run(async a =>
      (await a.ctx.remote.list(dir, { needStat: false }))
        .filter(x => !a.ignored(x.rel))
        .sort(byDirThenName),
    );
  }
}
