import * as vscode from 'vscode';
import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Config } from './config';
import { FileStat, describeConflict, sha1 } from './conflict';
import { hasMarkers, isBinary, mergeBytes } from './merge';
import { TMP_EXT } from './remote';
import { ConflictResult, Ctx, Fetched, RaceError, fetchRemote, forceUpload, saveLocal, tryUpload } from './transfer';

export interface BackupSink {
  save(rel: string, content: Buffer, info: { reason: 'overwrite' | 'upload' | 'download'; user?: string; time?: number }): Promise<unknown>;
  list(rel: string): Promise<{ id: string; rel: string; time: number; size: number; hash: string; reason: 'overwrite' | 'upload' | 'download'; user?: string }[]>;
  read(rel: string, id: string): Promise<Buffer | undefined>;
  listFiles(): Promise<{ rel: string; latest: { id: string; rel: string; time: number; size: number; hash: string; reason: 'overwrite' | 'upload' | 'download'; user?: string }; count: number }[]>;
}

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
  diffUri?: (rel: string, text: string) => vscode.Uri;
  prompting?: Set<string>;
  backups?: BackupSink;
  log?: (line: string) => void;
}

const fallbackPrompting = new WeakMap<App, Set<string>>();
function promptingOf(a: App): Set<string> {
  if (a.prompting) return a.prompting;
  let set = fallbackPrompting.get(a);
  if (!set) {
    set = new Set<string>();
    fallbackPrompting.set(a, set);
  }
  return set;
}

const chains = new Map<string, Promise<void>>();
/** งานของไฟล์เดียวกันต้องรันทีละงาน กัน save รัวๆ แล้วเจอ conflict กับตัวเอง */
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  const cleanup = () => { if (chains.get(key) === tail) chains.delete(key); };
  const tail = next.then(cleanup, cleanup);
  chains.set(key, tail);
  return next;
}
/** มีงานของไฟล์นี้กำลังรันหรือรอคิวอยู่ */
export const busy = (key: string) => chains.has(key);

export class DirtyError extends Error {}
/** เทียบ URI ของไฟล์ในเครื่อง: บน Windows ไม่สนตัวพิมพ์เล็ก/ใหญ่ เพื่อจับไฟล์ที่เปิดค้างแม้เคสต่างจากเซิร์ฟเวอร์ */
export const sameUri = (a: vscode.Uri, b: vscode.Uri, platform: string = process.platform): boolean => {
  const sa = a.scheme ?? 'file';
  const sb = b.scheme ?? 'file';
  if (sa !== sb) return false;
  if (platform === 'win32' && sa === 'file') return a.fsPath.toLowerCase() === b.fsPath.toLowerCase();
  return a.toString() === b.toString();
};
export const isDirty = (uri: vscode.Uri) => vscode.workspace.textDocuments.some(d => d.isDirty && sameUri(d.uri, uri));
export const dirtyMessage = (rel: string) => `${rel} มีการแก้ที่ยังไม่ได้ save ให้ save ก่อนแล้วลองอีกครั้ง`;

export async function readLocal(uri: vscode.Uri): Promise<Buffer | undefined> {
  try {
    return await readFile(uri.fsPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

const WIN_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_DELAYS = [30, 60, 120, 240, 400];

/**
 * เขียนไฟล์ลงเครื่องอย่างปลอดภัยโดยไม่ลบไฟล์เดิมก่อน:
 * - ไม่ใช้ `vscode.workspace.fs.rename(..., { overwrite: true })` เพราะบน Windows VS Code จะลบไฟล์ปลายทางก่อนแล้วค่อย rename
 *   ถ้า Windows Defender / โปรแกรมอื่นล็อกไฟล์ชั่วคราวจะทำให้ไฟล์ต้นฉบับหายไปเลย
 * - ใช้ `fs.rename` (MoveFileExW) พร้อม retry เมื่อติด lock และถ้ายังติด open-handle จะ fallback เขียนทับ in-place แทน
 */
export async function safeWriteLocalFile(
  uri: vscode.Uri,
  content: Uint8Array,
  beforeReplace?: () => void,
  renameFn: (from: string, to: string) => Promise<void> = rename,
  sleepFn: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<void> {
  const tmp = vscode.Uri.file(`${uri.fsPath}.${randomBytes(4).toString('hex')}${TMP_EXT}`);
  let tmpCleaned = false;
  try {
    await vscode.workspace.fs.writeFile(tmp, content); // สร้างโฟลเดอร์แม่ให้อัตโนมัติ และไม่ทำให้เกิด onDidSave
    beforeReplace?.();
    let lastLockErr: unknown;
    for (let i = 0; ; i++) {
      try {
        await renameFn(tmp.fsPath, uri.fsPath);
        tmpCleaned = true;
        return;
      } catch (e: any) {
        if (!WIN_LOCK_CODES.has(e?.code)) throw e;
        lastLockErr = e;
        if (i >= RENAME_DELAYS.length) break;
        await sleepFn(RENAME_DELAYS[i]);
      }
    }
    // ยังติด EPERM/EBUSY (เช่น มี process อื่นเปิดไฟล์ค้างแบบไม่ยอมให้ rename): เขียนทับ in-place แทนการลบไฟล์เดิม
    beforeReplace?.();
    try {
      await vscode.workspace.fs.writeFile(uri, content);
    } catch {
      throw lastLockErr;
    }
    await rm(tmp.fsPath, { force: true }).catch(() => {});
    tmpCleaned = true;
  } catch (e) {
    if (!tmpCleaned) await rm(tmp.fsPath, { force: true }).catch(() => {});
    throw e;
  }
}

/** ทางเดียวที่เขียนไฟล์ในเครื่องจากเซิร์ฟเวอร์: ไม่เขียนทับ editor ที่ยังไม่ save และขยับ base หลังเขียนสำเร็จเท่านั้น */
export async function writeLocal(a: App, rel: string, uri: vscode.Uri, content: Uint8Array, remote: Fetched): Promise<void> {
  const checkClean = () => { if (isDirty(uri)) throw new DirtyError(dirtyMessage(rel)); };
  checkClean();
  await saveLocal(a.ctx, rel, remote, () => safeWriteLocalFile(uri, content, checkClean));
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

/** ยืนยันก่อนอัปโหลดเมื่อโปรไฟล์เปิด confirmUpload (เช่น Production) */
export async function confirmProductionUpload(a: App, label: string): Promise<boolean> {
  if (!a.cfg?.confirmUpload) return true;
  const ok = await vscode.window.showWarningMessage(
    `ยืนยันอัปโหลด ${label} ไปยัง ${a.cfg.profile ? `[${a.cfg.profile}] ` : ''}${a.cfg.host}?`,
    { modal: true, detail: 'โปรไฟล์นี้เปิด confirmUpload เพื่อป้องกันการอัปโหลดผิดเซิร์ฟเวอร์' },
    'อัปโหลด',
  );
  return ok === 'อัปโหลด';
}

export async function uploadFlow(a: App, rel: string, uri: vscode.Uri, interactive: boolean, skipConfirm = false): Promise<void> {
  if (a.cfg?.confirmUpload && !skipConfirm) {
    if (!interactive && a.pending.has(rel)) return; // กดยกเลิกไว้ ไม่ถามซ้ำตอน save
    const preLocal = Buffer.from(await vscode.workspace.fs.readFile(uri));
    if (hasMarkerError(rel, preLocal)) {
      a.unsent.add(rel);
      a.refreshStatus();
      return;
    }
    if (!(await confirmProductionUpload(a, rel))) {
      a.log?.(`UPLOAD CANCELLED ${rel} (confirmUpload)`);
      return;
    }
  }
  const conflict = await serial(rel, async () => {
    const local = Buffer.from(await vscode.workspace.fs.readFile(uri));
    if (hasMarkerError(rel, local)) {
      a.unsent.add(rel);
      a.refreshStatus();
      return undefined;
    }
    if (!interactive && a.pending.has(rel)) return undefined; // กดยกเลิกไว้ ไม่ถามซ้ำตอน save
    let prevBase: Buffer | undefined;
    if (a.backups) {
      try { prevBase = await a.ctx.bases.content(rel); } catch { prevBase = undefined; }
    }
    const t0 = Date.now();
    const spin = vscode.window.setStatusBarMessage(`$(sync~spin) กำลังอัปโหลด ${rel}…`);
    let r;
    try {
      r = await tryUpload(a.ctx, rel, local).catch(e => {
        a.log?.(`UPLOAD FAIL ${rel} (${Date.now() - t0}ms): ${e?.message ?? e}`);
        a.unsent.add(rel);
        a.refreshStatus();
        throw e;
      });
    } finally {
      spin.dispose();
    }
    const ms = Date.now() - t0;
    if (r.kind === 'uploaded') {
      if (prevBase && sha1(prevBase) !== sha1(local)) {
        try { await a.backups?.save(rel, prevBase, { reason: 'upload' }); } catch { /* best-effort */ }
      }
      a.log?.(`UPLOAD OK ${rel} (${ms}ms)${r.metaFailed ? ' [meta failed]' : ''}`);
      uploaded(a, rel);
      if (r.metaFailed) vscode.window.showWarningMessage(`อัปโหลด ${rel} แล้ว แต่บันทึกชื่อผู้แก้ไม่สำเร็จ`);
      else vscode.window.setStatusBarMessage(`$(check) อัปโหลด ${rel}`, 3000);
      return undefined;
    }
    a.log?.(`CONFLICT ${rel} (${r.decision.reason}${r.decision.user ? ` by ${r.decision.user}` : ''})`);
    // ใส่ pending ก่อนปล่อย lock และก่อนถาม: แจ้งเตือนที่หายไปเองยังเหลือ ⚠ ใน status bar ทางที่จัดการสำเร็จจะเอาออกเอง
    a.pending.add(rel);
    a.refreshStatus();
    return { local, r };
  });
  if (conflict) await resolveConflict(a, rel, uri, conflict.local, conflict.r);
}

async function resolveConflict(a: App, rel: string, uri: vscode.Uri, local: Buffer, r: ConflictResult): Promise<void> {
  const prompting = promptingOf(a);
  if (prompting.has(rel)) return;
  prompting.add(rel);
  let reupload = false;
  let raced = false;
  try {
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
        if (isDirty(uri)) {
          vscode.window.showWarningMessage(`${rel}: save ก่อนแล้วกด Merge อีกครั้ง`);
          return;
        }
        const hadConflict = await serial(rel, () => mergeFlow(a, rel, uri, theirs, r.remoteStat!, d.user));
        if (hadConflict) {
          vscode.window.showWarningMessage(`${rel}: มีบรรทัดที่ชนกัน แก้ส่วนที่มี <<<<<<< แล้ว save เพื่ออัปโหลด`);
          return;
        }
        reupload = true;
        break;
      }
      if (pick === 'เขียนทับ' || pick === 'อัปโหลดใหม่') {
        const isDeleted = d.reason === 'deleted';
        const confirmBtn = isDeleted ? 'อัปโหลดใหม่' : 'เขียนทับ';
        const ok = await vscode.window.showWarningMessage(
          isDeleted ? `ยืนยันอัปโหลด ${rel} ใหม่?` : `ยืนยันเขียนทับ ${rel}?`,
          {
            modal: true,
            detail: isDeleted
              ? 'ไฟล์นี้ถูกลบออกจากเซิร์ฟเวอร์แล้ว จะอัปโหลดไฟล์ในเครื่องขึ้นไปสร้างใหม่'
              : `งานของ${d.user ?? 'คนอื่น'}บนเซิร์ฟเวอร์จะถูกแทนที่ด้วยไฟล์ของคุณ`,
          },
          confirmBtn,
        );
        if (ok !== confirmBtn) continue;
        const res = await serial(rel, async () => {
          if (isDirty(uri)) return { kind: 'dirty' as const };
          const now = Buffer.from(await vscode.workspace.fs.readFile(uri)); // อ่านใหม่: ระหว่างรอกดปุ่มอาจ save เพิ่มไปแล้ว
          if (hasMarkerError(rel, now)) return { kind: 'markers' as const };
          if (theirs && a.backups) {
            try { await a.backups.save(rel, theirs, { reason: 'overwrite', user: d.user }); } catch { /* best-effort */ }
          }
          const t0 = Date.now();
          const seen = theirs && r.remoteStat && { stat: r.remoteStat, data: theirs };
          const up = await forceUpload(a.ctx, rel, now, seen).catch(e => {
            if (e instanceof RaceError) return { kind: 'raced' as const };
            a.log?.(`OVERWRITE FAIL ${rel} (${Date.now() - t0}ms): ${e?.message ?? e}`);
            throw e;
          });
          if (up.kind === 'raced') return up;
          const ms = Date.now() - t0;
          a.log?.(`OVERWRITE OK ${rel} (${ms}ms)${up.kind === 'uploaded' && up.metaFailed ? ' [meta failed]' : ''}`);
          uploaded(a, rel);
          return up;
        });
        if (res.kind === 'dirty') {
          vscode.window.showWarningMessage(`${rel}: save ก่อนแล้วกด${confirmBtn}อีกครั้ง`);
          return;
        }
        if (res.kind === 'markers') return;
        if (res.kind === 'raced') { // มีคนแก้ระหว่างรอกดยืนยัน: ตรวจใหม่แล้วถามจากของล่าสุด
          a.log?.(`OVERWRITE STOPPED ${rel} (changed on server while confirming)`);
          reupload = raced = true;
          break;
        }
        if (res.kind === 'uploaded' && res.metaFailed) {
          vscode.window.showWarningMessage(`อัปโหลด ${rel} แล้ว แต่บันทึกชื่อผู้แก้ไม่สำเร็จ`);
        } else {
          vscode.window.setStatusBarMessage(`$(check) ${isDeleted ? 'อัปโหลด' : 'เขียนทับ'} ${rel}`, 3000);
        }
        return;
      }
      return; // ยกเลิก หรือปิดแจ้งเตือน: ยังค้างใน pending
    }
  } finally {
    prompting.delete(rel);
  }
  if (reupload) await uploadFlow(a, rel, uri, true, raced); // ตรวจซ้ำอีกรอบ เผื่อมีคนแก้ระหว่าง merge (นอก serial และ prompting) raced = ยืนยันเขียนทับไปแล้ว ไม่ถาม confirmUpload ซ้ำ
}

async function mergeFlow(a: App, rel: string, uri: vscode.Uri, theirs: Buffer, remoteStat: FileStat, user?: string): Promise<boolean> {
  const ours = Buffer.from(await vscode.workspace.fs.readFile(uri)); // อ่านใหม่: ระหว่างรอกดปุ่มอาจ save เพิ่มไปแล้ว
  const base = await a.ctx.bases.content(rel); // undefined = ไม่มี base (merge แบบ 2 ฝั่ง)
  const m = mergeBytes(base, ours, theirs, user ?? 'เซิร์ฟเวอร์');
  if (!m) throw new Error(`${rel}: ไฟล์ในเครื่องกับบนเซิร์ฟเวอร์ใช้ encoding คนละแบบ (เช่น UTF-8 กับ TIS-620) Merge ให้ไม่ได้ แปลงไฟล์ในเครื่องให้ตรงกันก่อน หรือเลือกเขียนทับ`);
  // เขียนไม่ได้ (เช่น editor ยังไม่ save → DirtyError) ยังค้างใน pending ที่ resolveConflict ใส่ไว้
  await writeLocal(a, rel, uri, m.data, { stat: remoteStat, data: theirs }); // ของบนเซิร์ฟเวอร์เป็น base ใหม่หลังเขียนเสร็จ
  a.pending.delete(rel);
  if (m.conflict) a.unsent.add(rel); // ยังมี conflict marker บนดิสก์: ห้ามแสดงสถานะสีเขียว แต่ให้ save หลังแก้เสร็จอัปโหลดได้
  a.refreshStatus();
  a.log?.(`MERGE ${rel} (${m.conflict ? 'markers' : 'clean'})`);
  return m.conflict;
}

/** encoding ที่ editor ใช้เปิดไฟล์นี้ (VS Code 1.100+) undefined = UTF-8 หรือไม่รู้ */
async function editorEncoding(uri: vscode.Uri): Promise<string | undefined> {
  const { encoding } = (await vscode.workspace.openTextDocument(uri)) as { encoding?: string };
  return encoding?.startsWith('utf') ? undefined : encoding;
}

export async function showDiff(a: App, rel: string, uri: vscode.Uri, theirs: Buffer) {
  let left: vscode.Uri;
  let right = uri;
  if (a.diffUri) {
    const local = await readLocal(uri);
    const oursReadable = !local || isUtf8(local);
    const encoding = oursReadable && isUtf8(theirs) ? undefined : await editorEncoding(uri);
    // shortcut: ไม่ได้ตั้ง files.encoding ถือว่าเป็นไทย (TIS-620 เป็นส่วนหนึ่งของ windows-874) ถ้ามีทีมที่ใช้ภาษาอื่นค่อยให้เลือก
    const text = async (b: Buffer): Promise<string> => isUtf8(b) ? b.toString('utf8')
      : encoding ? (vscode.workspace as any).decode(b, { encoding }) : new TextDecoder('windows-874').decode(b);
    left = a.diffUri(rel, await text(theirs));
    // editor อ่านไฟล์นี้ผิด encoding: แสดงฝั่งเราแบบอ่านอย่างเดียว เพราะถ้าแก้แล้ว save จาก editor ตัวอักษรไทยในไฟล์จะหาย
    if (!oursReadable && !encoding) right = a.diffUri(`.team-sftp-local/${rel}`, await text(local!));
  } else {
    const file = join(a.storageDir, 'remote-view', sha1(Buffer.from(rel)), posix.basename(rel));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, theirs);
    left = vscode.Uri.file(file);
  }
  await vscode.commands.executeCommand('vscode.diff', left, right, `${rel} (เซิร์ฟเวอร์ ↔ ของคุณ)`);
}

function notifyDownloaded(rel: string) {
  vscode.window.setStatusBarMessage(`$(check) ดาวน์โหลด ${rel} เสร็จแล้ว`, 5000);
  void vscode.window.showInformationMessage(`Team SFTP: ดาวน์โหลด ${rel} เสร็จแล้ว`);
}

export async function downloadFlow(a: App, rel: string, uri: vscode.Uri): Promise<void> {
  const step = await serial(rel, async (): Promise<{ kind: 'done' } | { kind: 'dirty' } | { kind: 'confirm'; remote: Fetched; fetchMs: number }> => {
    if (isDirty(uri)) return { kind: 'dirty' };
    const t0 = Date.now();
    const spin = vscode.window.setStatusBarMessage(`$(sync~spin) กำลังดาวน์โหลด ${rel}…`);
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Team SFTP: กำลังดาวน์โหลด ${rel}…` },
        async () => {
          const remote = await fetchRemote(a.ctx, rel);
          const local = await readLocal(uri);
          const hash = local && sha1(local);
          // save แล้วแต่ยังไม่ได้อัปโหลด (หรือไม่มี base และต่างจากเซิร์ฟเวอร์): ดาวน์โหลดทับจะทำงานหาย
          if (hash && hash !== (await a.ctx.bases.get(rel))?.hash && hash !== sha1(remote.data)) {
            return { kind: 'confirm', remote, fetchMs: Date.now() - t0 };
          }
          await writeLocal(a, rel, uri, remote.data, remote);
          a.pending.delete(rel);
          a.refreshStatus();
          a.log?.(`DOWNLOAD OK ${rel} (${Date.now() - t0}ms)`);
          return { kind: 'done' };
        },
      );
    } catch (e: any) {
      a.log?.(`DOWNLOAD FAIL ${rel} (${Date.now() - t0}ms): ${e?.message ?? e}`);
      throw e;
    } finally {
      spin.dispose();
    }
  });
  if (step.kind === 'dirty') {
    vscode.window.showWarningMessage(dirtyMessage(rel));
    return;
  }
  if (step.kind === 'done') {
    notifyDownloaded(rel);
    return;
  }

  const ok = await vscode.window.showWarningMessage(`${rel} ในเครื่องมีการแก้ที่ยังไม่ได้อัปโหลด จะดาวน์โหลดทับไหม?`, { modal: true }, 'ดาวน์โหลดทับ');
  if (ok !== 'ดาวน์โหลดทับ') return;

  const dirty = await serial(rel, async () => {
    if (isDirty(uri)) return true;
    const t1 = Date.now();
    try {
      await writeLocal(a, rel, uri, step.remote.data, step.remote);
      a.pending.delete(rel);
      a.refreshStatus();
      a.log?.(`DOWNLOAD OK ${rel} (${step.fetchMs + (Date.now() - t1)}ms)`);
      return false;
    } catch (e: any) {
      a.log?.(`DOWNLOAD FAIL ${rel} (${step.fetchMs + (Date.now() - t1)}ms): ${e?.message ?? e}`);
      throw e;
    }
  });
  if (dirty) vscode.window.showWarningMessage(dirtyMessage(rel));
  else notifyDownloaded(rel);
}
