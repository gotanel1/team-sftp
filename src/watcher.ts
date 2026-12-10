import * as vscode from 'vscode';
import { ago, isRemoteChanged, sha1 } from './conflict';
import { readMeta } from './meta';
import { App, downloadFlow, serial, showDiff } from './ui';

export class Watcher implements vscode.Disposable {
  private notified = new Map<string, string>(); // rel → stat ที่แจ้งไปแล้ว กันแจ้งซ้ำ
  private timer = setInterval(() => void this.checkAll(), 30_000);
  private sub = vscode.workspace.onDidOpenTextDocument(d => void this.check(d.uri));

  constructor(
    private app: () => App | undefined, // ใช้ app ที่เปิดอยู่แล้วเท่านั้น จะไม่ถามรหัสผ่านเอง
    private relOf: (uri: vscode.Uri) => string | undefined,
    private uriOf: (rel: string) => vscode.Uri,
  ) {}

  private async checkAll() {
    for (const doc of vscode.workspace.textDocuments) await this.check(doc.uri);
  }

  private async check(uri: vscode.Uri) {
    const a = this.app();
    const rel = this.relOf(uri);
    if (!a || !rel || a.ignored(rel) || a.pending.has(rel)) return;
    try {
      // serial: ไม่ตรวจระหว่างที่ไฟล์นี้กำลังอัปโหลด ไม่งั้นจะเห็นไฟล์ที่ตัวเองเพิ่งอัปเป็นของคนอื่น
      const found = await serial(rel, () => this.detect(a, rel));
      if (!found) return;
      const pick = await vscode.window.showInformationMessage(`${rel} ถูกแก้บนเซิร์ฟเวอร์โดย ${found.who}`, 'ดู diff', 'ดาวน์โหลด', 'ไม่สนใจ');
      if (pick === 'ดู diff') await showDiff(a, rel, this.uriOf(rel), found.theirs);
      if (pick === 'ดาวน์โหลด') await serial(rel, () => downloadFlow(a, rel, this.uriOf(rel)));
    } catch {
      // ออฟไลน์หรือเซิร์ฟเวอร์มีปัญหา: status bar บอกอยู่แล้ว รอบหน้าค่อยลองใหม่
    }
  }

  private async detect(a: App, rel: string): Promise<{ who: string; theirs: Buffer } | undefined> {
    const base = await a.ctx.bases.get(rel);
    const stat = base && (await a.ctx.remote.stat(rel));
    if (!base || !stat) return; // ไม่มี base หรือไฟล์ถูกลบ: ไปแจ้งตอนอัปโหลด
    const meta = await readMeta(a.ctx.remote, rel);
    if (!isRemoteChanged(base, stat, meta)) return;
    const key = `${stat.mtime}:${stat.size}:${meta?.hash}`;
    if (this.notified.get(rel) === key) return;
    this.notified.set(rel, key);

    // meta อย่างเดียวเชื่อไม่ได้ (เขียน meta ไม่สำเร็จ หรือมีคนแก้นอก extension) ต้องเทียบ hash ของไฟล์จริง
    const theirs = await a.ctx.remote.get(rel);
    const hash = sha1(theirs);
    if (hash === base.hash) return void (await a.ctx.bases.set(rel, stat, theirs)); // เนื้อหาเหมือนเดิม
    return { who: meta?.hash === hash ? `${meta.user} ${ago(meta.time)}` : 'ไม่ทราบผู้แก้', theirs };
  }

  dispose() {
    clearInterval(this.timer);
    this.sub.dispose();
  }
}
