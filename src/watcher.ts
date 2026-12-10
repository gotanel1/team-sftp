import * as vscode from 'vscode';
import { ago, isRemoteChanged, sha1 } from './conflict';
import { readMeta } from './meta';
import { App, busy, downloadFlow, serial, showDiff } from './ui';

interface Found { key: string; who: string; theirs: Buffer }

export class Watcher implements vscode.Disposable {
  private notified = new Map<string, string>(); // rel → stat ที่แจ้งไปแล้ว กันแจ้งซ้ำ
  private checking = false;
  private timer = setInterval(() => void this.checkAll(), 30_000);
  private sub = vscode.workspace.onDidOpenTextDocument(d => void this.check(d.uri));

  constructor(
    private app: () => App | undefined, // ใช้ app ที่เปิดอยู่แล้วเท่านั้น จะไม่ถามรหัสผ่านเอง
    private relOf: (uri: vscode.Uri) => string | undefined,
    private uriOf: (rel: string) => vscode.Uri,
  ) {}

  private async checkAll() {
    if (this.checking) return; // รอบก่อนยังไม่จบ (เซิร์ฟเวอร์ช้า)
    this.checking = true;
    try {
      for (const doc of vscode.workspace.textDocuments) await this.check(doc.uri);
    } finally {
      this.checking = false;
    }
  }

  private async check(uri: vscode.Uri) {
    const a = this.app();
    const rel = this.relOf(uri);
    // busy: ไฟล์กำลังอัปโหลด/ดาวน์โหลดอยู่ รอบหน้าค่อยดู
    if (!a || !rel || a.ignored(rel) || a.pending.has(rel) || busy(rel)) return;
    let found: Found | undefined;
    try {
      // serial: ไม่ตรวจระหว่างที่ไฟล์นี้กำลังอัปโหลด ไม่งั้นจะเห็นไฟล์ที่ตัวเองเพิ่งอัปเป็นของคนอื่น
      found = await serial(rel, () => this.detect(a, rel));
    } catch {
      return; // ออฟไลน์หรือเซิร์ฟเวอร์มีปัญหา: status bar บอกอยู่แล้ว รอบหน้าค่อยลองใหม่
    }
    if (!found) return;
    this.notified.set(rel, found.key);
    a.changed.add(rel);
    a.refreshStatus();
    void this.alert(a, rel, found); // ไม่รอคนกด จะได้ไม่ค้างรอบตรวจ
  }

  private async detect(a: App, rel: string): Promise<Found | undefined> {
    const base = await a.ctx.bases.get(rel);
    const stat = base && (await a.ctx.remote.stat(rel));
    if (!base || !stat) return; // ไม่มี base หรือไฟล์ถูกลบ: ไปแจ้งตอนอัปโหลด
    const meta = await readMeta(a.ctx.remote, rel);
    if (!isRemoteChanged(base, stat, meta)) return;
    const key = `${stat.mtime}:${stat.size}:${meta?.hash}`;
    if (this.notified.get(rel) === key) return;

    // meta อย่างเดียวเชื่อไม่ได้ (เขียน meta ไม่สำเร็จ หรือมีคนแก้นอก extension) ต้องเทียบ hash ของไฟล์จริง
    const theirs = await a.ctx.remote.get(rel);
    const hash = sha1(theirs);
    if (hash === base.hash) {
      await a.ctx.bases.set(rel, stat, theirs); // เนื้อหาเหมือนเดิม
      this.notified.set(rel, key); // ไม่ต้องโหลดซ้ำทุกรอบ
      return;
    }
    return { key, who: meta?.hash === hash ? `${meta.user} ${ago(meta.time)}` : 'ไม่ทราบผู้แก้', theirs };
  }

  private async alert(a: App, rel: string, found: Found) {
    const pick = await vscode.window.showInformationMessage(`${rel} ถูกแก้บนเซิร์ฟเวอร์โดย ${found.who}`, 'ดู diff', 'ดาวน์โหลด', 'ไม่สนใจ');
    try {
      if (pick === 'ดู diff') await showDiff(a, rel, this.uriOf(rel), found.theirs);
      if (pick === 'ดาวน์โหลด') await serial(rel, () => downloadFlow(a, rel, this.uriOf(rel)));
    } catch (e: any) {
      vscode.window.showErrorMessage(`Team SFTP: ${e?.message ?? e}`);
    }
  }

  dispose() {
    clearInterval(this.timer);
    this.sub.dispose();
  }
}
