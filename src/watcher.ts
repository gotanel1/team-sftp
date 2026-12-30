import * as vscode from 'vscode';
import { ago, sha1 } from './conflict';
import { readMeta } from './meta';
import { isRetryable } from './remote';
import { App, busy, downloadFlow, serial, showDiff } from './ui';

interface Found { key: string; who: string; theirs: Buffer }

export class Watcher implements vscode.Disposable {
  private notified = new Map<string, string>(); // rel → stat ที่แจ้งไปแล้ว กันแจ้งซ้ำ
  private checking = false;
  private disposed = false;
  private timer = setInterval(() => void this.checkAll(), 30_000);
  private sub = vscode.workspace.onDidOpenTextDocument(d => void this.check(d.uri));

  constructor(
    private app: () => App | undefined, // ใช้ app ที่เปิดอยู่แล้วเท่านั้น จะไม่ถามรหัสผ่านเอง
    private relOf: (uri: vscode.Uri) => string | undefined,
    private uriOf: (rel: string) => vscode.Uri,
  ) {}

  reset() {
    this.notified.clear();
  }

  private openFileUris(): vscode.Uri[] {
    const groups = vscode.window.tabGroups?.all;
    if (!groups) return vscode.workspace.textDocuments.filter(d => d.uri.scheme === 'file').map(d => d.uri);
    const seen = new Set<string>();
    const out: vscode.Uri[] = [];
    for (const g of groups) {
      for (const tab of g.tabs) {
        const uri = (tab.input as { uri?: vscode.Uri } | undefined)?.uri;
        if (!uri || uri.scheme !== 'file') continue;
        const key = uri.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(uri);
      }
    }
    return out;
  }

  private async checkAll() {
    if (this.checking || this.disposed) return; // รอบก่อนยังไม่จบ (เซิร์ฟเวอร์ช้า)
    this.checking = true;
    try {
      for (const uri of this.openFileUris()) {
        if (this.disposed) return;
        const ok = await this.check(uri);
        if (!ok) return; // เน็ตหลุด/timeout: หยุดรอบนี้ทันที ไม่ไล่ยิงแท็บที่เหลือให้บล็อกคิว Upload/Download
      }
    } finally {
      this.checking = false;
    }
  }

  private async check(uri: vscode.Uri): Promise<boolean> {
    if (this.disposed) return true;
    const a = this.app();
    const rel = this.relOf(uri);
    // busy: ไฟล์กำลังอัปโหลด/ดาวน์โหลดอยู่ รอบหน้าค่อยดู
    if (!a || !rel || a.ignored(rel) || a.pending.has(rel) || busy(rel) || a.ctx.remote.asksUser) return true;
    let found: Found | undefined;
    try {
      // serial: ไม่ตรวจระหว่างที่ไฟล์นี้กำลังอัปโหลด ไม่งั้นจะเห็นไฟล์ที่ตัวเองเพิ่งอัปเป็นของคนอื่น
      found = await serial(rel, () => this.detect(a, rel));
    } catch (e) {
      return !isRetryable(e); // ออฟไลน์หรือ timeout: คืน false เพื่อหยุดรอบ checkAll ทันที
    }
    if (!found || this.disposed || this.app() !== a) return true;
    this.notified.set(rel, found.key);
    a.changed.add(rel);
    a.refreshStatus();
    void this.alert(a, rel, found); // ไม่รอคนกด จะได้ไม่ค้างรอบตรวจ
    return true;
  }

  private async detect(a: App, rel: string): Promise<Found | undefined> {
    const base = await a.ctx.bases.get(rel);
    const stat = base && (await a.ctx.remote.stat(rel));
    if (!base || !stat) return; // ไม่มี base หรือไฟล์ถูกลบ: ไปแจ้งตอนอัปโหลด
    // stat อย่างเดียวก่อน: ไม่เปลี่ยนไม่ต้องอ่าน meta หรือไฟล์ (กันเปิด FTP data connection ทุก 30 วินาที)
    if (stat.mtime === base.mtime && stat.size === base.size) return;
    const key = `${stat.mtime}:${stat.size}`;
    if (this.notified.get(rel) === key) return;

    // meta อย่างเดียวเชื่อไม่ได้ (เขียน meta ไม่สำเร็จ หรือมีคนแก้นอก extension) ต้องเทียบ hash ของไฟล์จริง
    const theirs = await a.ctx.remote.get(rel);
    const hash = sha1(theirs);
    if (hash === base.hash) {
      await a.ctx.bases.set(rel, stat, theirs); // เนื้อหาเหมือนเดิม
      this.notified.set(rel, key); // ไม่ต้องโหลดซ้ำทุกรอบ
      return;
    }
    const meta = await readMeta(a.ctx.remote, rel).catch(() => undefined);
    return { key, who: meta?.hash === hash ? `${meta.user} ${ago(meta.time)}` : 'ไม่ทราบผู้แก้', theirs };
  }

  private async alert(a: App, rel: string, found: Found) {
    const pick = await vscode.window.showInformationMessage(`${rel} ถูกแก้บนเซิร์ฟเวอร์โดย ${found.who}`, 'ดู diff', 'ดาวน์โหลด', 'ไม่สนใจ');
    if (this.disposed || this.app() !== a) return;
    try {
      if (pick === 'ดู diff') await showDiff(a, rel, this.uriOf(rel), found.theirs);
      else if (pick === 'ดาวน์โหลด') await downloadFlow(a, rel, this.uriOf(rel));
      else if (pick === 'ไม่สนใจ') {
        a.changed.delete(rel);
        a.refreshStatus();
      }
    } catch (e: any) {
      vscode.window.showErrorMessage(`Team SFTP: ${e?.message ?? e}`);
    }
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.sub.dispose();
  }
}
