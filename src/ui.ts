import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Config } from './config';
import { FileStat, describeConflict, sha1 } from './conflict';
import { hasMarkers, isBinary, merge3 } from './merge';
import { TMP_EXT } from './remote';
import { ConflictResult, Ctx, Fetched, fetchRemote, forceUpload, saveLocal, tryUpload } from './transfer';

export interface App {
  cfg: Config;
  ctx: Ctx;
  root: string;
  storageDir: string;
  secretKey: string;
  pending: Set<string>;
  changed: Set<string>; // watcher เห็นว่าถูกแก้บนเซิร์ฟเวอร์ ยังไม่ได้ดาวน์โหลดหรืออัปโหลด
  unsent: Set<string>; // save แล้วแต่อัปโหลดไม่สำเร็จ (เช่น ออฟไลน์) Resolve จะลองใหม่ให้
  ignored: (rel: string) => boolean;
  refreshStatus(): void;
}

const chains = new Map<string, Promise<void>>();
/** งานของไฟล์เดียวกันต้องรันทีละงาน กัน save รัวๆ แล้วเจอ conflict กับตัวเอง */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = next.then(() => {}, () => {});
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}
/** มีงานของไฟล์นี้กำลังรันหรือรอคิวอยู่ */
export const busy = (key: string) => chains.has(key);

export class DirtyError extends Error {}
export const isDirty = (uri: vscode.Uri) => vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.toString() === uri.toString());
export const dirtyMessage = (rel: string) => `${rel} มีการแก้ที่ยังไม่ได้ save ให้ save ก่อนแล้วลองอีกครั้ง`;

export async function readLocal(uri: vscode.Uri): Promise<Buffer | undefined> {
  try {
    return await readFile(uri.fsPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

/** ทางเดียวที่เขียนไฟล์ในเครื่องจากเซิร์ฟเวอร์: ไม่เขียนทับ editor ที่ยังไม่ save และขยับ base หลังเขียนสำเร็จเท่านั้น */
export async function writeLocal(a: App, rel: string, uri: vscode.Uri, content: Uint8Array, remote: Fetched): Promise<void> {
  if (isDirty(uri)) throw new DirtyError(dirtyMessage(rel));
  await saveLocal(a.ctx, rel, remote, async () => {
    // เขียนลง temp แล้ว rename ทับ: เขียนพังกลางทาง (disk เต็ม) ไฟล์เดิมยังอยู่ครบ ไม่ใช่ไฟล์ขาดที่ sync จะอัปโหลดขึ้นไป
    const tmp = vscode.Uri.file(`${uri.fsPath}.${randomBytes(4).toString('hex')}${TMP_EXT}`);
    try {
      await vscode.workspace.fs.writeFile(tmp, content); // ไม่ทำให้เกิด onDidSave
      if (isDirty(uri)) throw new DirtyError(dirtyMessage(rel)); // ตรวจซ้ำ: อาจเริ่มพิมพ์ระหว่างเขียน temp
      await vscode.workspace.fs.rename(tmp, uri, { overwrite: true });
    } catch (e) {
      await Promise.resolve(vscode.workspace.fs.delete(tmp)).catch(() => {});
      throw e;
    }
  });
  a.changed.delete(rel);
  a.unsent.delete(rel); // ไฟล์ในเครื่องตรงกับเซิร์ฟเวอร์แล้ว ไม่มีอะไรค้างส่ง
}

export function uploaded(a: App, rel: string) {
  a.pending.delete(rel);
  a.changed.delete(rel);
  a.unsent.delete(rel);
  a.refreshStatus();
}

/** ไฟล์ที่ยังมี conflict marker ห้ามขึ้นเซิร์ฟเวอร์ */
function hasMarkerError(rel: string, local: Buffer): boolean {
  if (isBinary(local) || !hasMarkers(local.toString('utf8'))) return false;
  vscode.window.showErrorMessage(`${rel} ยังมี conflict marker (<<<<<<<) อยู่ แก้ให้เสร็จก่อน แล้ว save อีกครั้ง`);
  return true;
}

export async function uploadFlow(a: App, rel: string, uri: vscode.Uri, interactive: boolean): Promise<void> {
  const local = Buffer.from(await vscode.workspace.fs.readFile(uri));
  if (hasMarkerError(rel, local)) return;
  if (!interactive && a.pending.has(rel)) return; // กดยกเลิกไว้ ไม่ถามซ้ำตอน save
  const r = await tryUpload(a.ctx, rel, local).catch(e => {
    a.unsent.add(rel);
    a.refreshStatus();
    throw e;
  });
  if (r.kind === 'uploaded') {
    uploaded(a, rel);
    if (r.metaFailed) vscode.window.showWarningMessage(`อัปโหลด ${rel} แล้ว แต่บันทึกชื่อผู้แก้ไม่สำเร็จ`);
    else vscode.window.setStatusBarMessage(`$(check) อัปโหลด ${rel}`, 3000);
    return;
  }
  await resolveConflict(a, rel, uri, local, r);
}

async function resolveConflict(a: App, rel: string, uri: vscode.Uri, local: Buffer, r: ConflictResult): Promise<void> {
  // ใส่ pending ก่อนถาม: แจ้งเตือนที่หายไปเองยังเหลือ ⚠ ใน status bar ทางที่จัดการสำเร็จจะเอาออกเอง
  a.pending.add(rel);
  a.refreshStatus();
  const d = r.decision;
  const theirs = d.reason === 'deleted' ? undefined : r.remoteContent; // changed/noBase มีเนื้อหาเสมอ (decide ต้องใช้ hash)
  const binary = isBinary(local) || (theirs !== undefined && isBinary(theirs));
  const choices = d.reason === 'deleted' ? ['อัปโหลดใหม่'] : binary ? ['เขียนทับ'] : ['ดู diff', 'Merge', 'เขียนทับ'];
  for (;;) {
    const pick = await vscode.window.showWarningMessage(describeConflict(rel, d), ...choices, 'ยกเลิก');
    if (pick === 'ดู diff' && theirs) {
      await showDiff(a, rel, uri, theirs);
      continue;
    }
    if (pick === 'Merge' && theirs && r.remoteStat) {
      if (!isDirty(uri)) return mergeFlow(a, rel, uri, theirs, r.remoteStat, d.user);
      vscode.window.showWarningMessage(`${rel}: save ก่อนแล้วกด Merge อีกครั้ง`);
    } else if (pick === 'เขียนทับ' || pick === 'อัปโหลดใหม่') {
      const ok = await vscode.window.showWarningMessage(
        `ยืนยันเขียนทับ ${rel}?`,
        { modal: true, detail: `งานของ${d.user ?? 'คนอื่น'}บนเซิร์ฟเวอร์จะถูกแทนที่ด้วยไฟล์ของคุณ` },
        'เขียนทับ',
      );
      if (ok !== 'เขียนทับ') continue;
      if (isDirty(uri)) {
        vscode.window.showWarningMessage(`${rel}: save ก่อนแล้วกดเขียนทับอีกครั้ง`);
        return;
      }
      const now = Buffer.from(await vscode.workspace.fs.readFile(uri)); // อ่านใหม่: ระหว่างรอกดปุ่มอาจ save เพิ่มไปแล้ว
      if (hasMarkerError(rel, now)) return;
      await forceUpload(a.ctx, rel, now);
      uploaded(a, rel);
      vscode.window.setStatusBarMessage(`$(check) เขียนทับ ${rel}`, 3000);
      return;
    }
    return; // ยกเลิก ปิดแจ้งเตือน หรือ Merge ไม่ได้เพราะยังไม่ save: ยังค้างใน pending
  }
}

async function mergeFlow(a: App, rel: string, uri: vscode.Uri, theirs: Buffer, remoteStat: FileStat, user?: string) {
  const ours = Buffer.from(await vscode.workspace.fs.readFile(uri)); // อ่านใหม่: ระหว่างรอกดปุ่มอาจ save เพิ่มไปแล้ว
  const base = (await a.ctx.bases.content(rel))?.toString('utf8') ?? ''; // ไม่มี base = merge แบบ 2 ฝั่ง
  const m = merge3(base, ours.toString('utf8'), theirs.toString('utf8'), user ?? 'เซิร์ฟเวอร์');
  // เขียนไม่ได้ (เช่น editor ยังไม่ save → DirtyError) ยังค้างใน pending ที่ resolveConflict ใส่ไว้
  await writeLocal(a, rel, uri, Buffer.from(m.text), { stat: remoteStat, data: theirs }); // ของบนเซิร์ฟเวอร์เป็น base ใหม่หลังเขียนเสร็จ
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
  if (isDirty(uri)) {
    vscode.window.showWarningMessage(dirtyMessage(rel));
    return;
  }
  const remote = await fetchRemote(a.ctx, rel);
  const local = await readLocal(uri);
  const hash = local && sha1(local);
  // save แล้วแต่ยังไม่ได้อัปโหลด (หรือไม่มี base และต่างจากเซิร์ฟเวอร์): ดาวน์โหลดทับจะทำงานหาย
  if (hash && hash !== (await a.ctx.bases.get(rel))?.hash && hash !== sha1(remote.data)) {
    const ok = await vscode.window.showWarningMessage(`${rel} ในเครื่องมีการแก้ที่ยังไม่ได้อัปโหลด จะดาวน์โหลดทับไหม?`, { modal: true }, 'ดาวน์โหลดทับ');
    if (ok !== 'ดาวน์โหลดทับ') return;
  }
  await writeLocal(a, rel, uri, remote.data, remote);
  a.pending.delete(rel);
  a.refreshStatus();
}
