import * as vscode from 'vscode';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Config } from './config';
import { FileStat, describeConflict, sha1 } from './conflict';
import { hasMarkers, isBinary, merge3 } from './merge';
import { ConflictResult, Ctx, download, forceUpload, tryUpload } from './transfer';

export interface App {
  cfg: Config;
  ctx: Ctx;
  root: string;
  storageDir: string;
  secretKey: string;
  pending: Set<string>;
  ignored: (rel: string) => boolean;
  refreshStatus(): void;
}

const chains = new Map<string, Promise<unknown>>();
/** งานของไฟล์เดียวกันต้องรันทีละงาน กัน save รัวๆ แล้วเจอ conflict กับตัวเอง */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  chains.set(key, next.catch(() => {}));
  return next;
}

export async function uploadFlow(a: App, rel: string, uri: vscode.Uri, interactive: boolean): Promise<void> {
  const local = Buffer.from(await vscode.workspace.fs.readFile(uri));
  if (!isBinary(local) && hasMarkers(local.toString('utf8'))) {
    vscode.window.showErrorMessage(`${rel} ยังมี conflict marker (<<<<<<<) อยู่ แก้ให้เสร็จก่อน แล้ว save อีกครั้ง`);
    return;
  }
  if (!interactive && a.pending.has(rel)) return; // กดยกเลิกไว้ ไม่ถามซ้ำตอน save
  const r = await tryUpload(a.ctx, rel, local);
  if (r.kind === 'uploaded') {
    a.pending.delete(rel);
    a.refreshStatus();
    if (r.metaFailed) vscode.window.showWarningMessage(`อัปโหลด ${rel} แล้ว แต่บันทึกชื่อผู้แก้ไม่สำเร็จ`);
    else vscode.window.setStatusBarMessage(`$(check) อัปโหลด ${rel}`, 3000);
    return;
  }
  await resolveConflict(a, rel, uri, local, r);
}

async function resolveConflict(a: App, rel: string, uri: vscode.Uri, local: Buffer, r: ConflictResult): Promise<void> {
  const d = r.decision;
  const theirs = d.reason === 'deleted' ? undefined : (r.remoteContent ?? (await a.ctx.remote.get(rel)));
  const binary = isBinary(local) || (theirs !== undefined && isBinary(theirs));
  const choices = d.reason === 'deleted' ? ['อัปโหลดใหม่'] : binary ? ['เขียนทับ'] : ['ดู diff', 'Merge', 'เขียนทับ'];
  for (;;) {
    const pick = await vscode.window.showWarningMessage(describeConflict(rel, d), ...choices, 'ยกเลิก');
    if (pick === 'ดู diff' && theirs) {
      await showDiff(a, rel, uri, theirs);
      continue;
    }
    if (pick === 'Merge' && theirs && r.remoteStat) return mergeFlow(a, rel, uri, local, theirs, r.remoteStat, d.user);
    if (pick === 'เขียนทับ' || pick === 'อัปโหลดใหม่') {
      const ok = await vscode.window.showWarningMessage(
        `ยืนยันเขียนทับ ${rel}?`,
        { modal: true, detail: `งานของ${d.user ?? 'คนอื่น'}บนเซิร์ฟเวอร์จะถูกแทนที่ด้วยไฟล์ของคุณ` },
        'เขียนทับ',
      );
      if (ok !== 'เขียนทับ') continue;
      await forceUpload(a.ctx, rel, local);
      a.pending.delete(rel);
      a.refreshStatus();
      vscode.window.setStatusBarMessage(`$(check) เขียนทับ ${rel}`, 3000);
      return;
    }
    a.pending.add(rel); // ยกเลิก หรือปิดแจ้งเตือน
    a.refreshStatus();
    return;
  }
}

async function mergeFlow(a: App, rel: string, uri: vscode.Uri, local: Buffer, theirs: Buffer, remoteStat: FileStat, user?: string) {
  const base = (await a.ctx.bases.content(rel))?.toString('utf8') ?? ''; // ไม่มี base = merge แบบ 2 ฝั่ง
  const m = merge3(base, local.toString('utf8'), theirs.toString('utf8'), user ?? 'เซิร์ฟเวอร์');
  await a.ctx.bases.set(rel, remoteStat, theirs); // ตอนนี้ของบนเซิร์ฟเวอร์คือ base ใหม่
  await vscode.workspace.fs.writeFile(uri, Buffer.from(m.text)); // ไม่ทำให้เกิด onDidSave
  a.pending.delete(rel);
  a.refreshStatus();
  if (m.conflict) {
    vscode.window.showWarningMessage(`${rel}: มีบรรทัดที่ชนกัน แก้ส่วนที่มี <<<<<<< แล้ว save เพื่ออัปโหลด`);
    return;
  }
  await uploadFlow(a, rel, uri, true); // ตรวจซ้ำอีกรอบ เผื่อมีคนแก้ระหว่าง merge
}

export async function showDiff(a: App, rel: string, uri: vscode.Uri, theirs: Buffer) {
  const file = join(a.storageDir, 'remote-view', sha1(Buffer.from(rel)), posix.basename(rel));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, theirs);
  await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(file), uri, `${rel} (เซิร์ฟเวอร์ ↔ ของคุณ)`);
}

export async function downloadFlow(a: App, rel: string, uri: vscode.Uri): Promise<void> {
  const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
  if (doc?.isDirty) {
    const ok = await vscode.window.showWarningMessage(`${rel} มีการแก้ที่ยังไม่ได้ save จะดาวน์โหลดทับไหม?`, { modal: true }, 'ดาวน์โหลดทับ');
    if (ok !== 'ดาวน์โหลดทับ') return;
  }
  const data = await download(a.ctx, rel);
  await vscode.workspace.fs.writeFile(uri, data);
  if (doc?.isDirty) {
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }
  a.pending.delete(rel);
  a.refreshStatus();
}
