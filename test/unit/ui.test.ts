import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { sha1 } from '../../src/conflict';
import * as transfer from '../../src/transfer';
import { App, BackupSink, DirtyError, busy, confirmProductionUpload, downloadFlow, safeWriteLocalFile, sameUri, showDiff, uploadFlow, writeLocal } from '../../src/ui';

vi.mock('vscode', async orig => {
  const m = await orig<typeof vscode>();
  return { ...m, commands: m.commands ?? { executeCommand: vi.fn(async () => undefined) } };
});
vi.mock('../../src/transfer', async orig => ({
  ...(await orig<typeof transfer>()),
  tryUpload: vi.fn(),
  forceUpload: vi.fn(),
  fetchRemote: vi.fn(),
}));

const ws = vscode.workspace as any;
const win = vscode.window as any;
const cmds = vscode.commands as any;
const stat = { mtime: 1, size: 6 };
let dir: string;
let storageDir: string;
let file: string;
let uri: vscode.Uri;

function makeApp(extra: Partial<App> = {}) {
  const bases = {
    set: vi.fn(async () => {}),
    get: vi.fn(async (): Promise<{ mtime: number; size: number; hash: string } | undefined> => undefined),
    content: vi.fn(async (): Promise<Buffer | undefined> => Buffer.from('base\n')),
  };
  return {
    storageDir,
    ctx: { bases, remote: {}, user: 'me' },
    pending: new Set<string>(),
    changed: new Set<string>(),
    unsent: new Set<string>(),
    refreshStatus: vi.fn(),
    ...extra,
  } as unknown as App & { ctx: { bases: typeof bases } };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'team-sftp-ui-'));
  storageDir = await mkdtemp(join(tmpdir(), 'team-sftp-storage-'));
  file = join(dir, 'a.txt');
  await writeFile(file, 'local\n');
  uri = vscode.Uri.file(file);
  ws.textDocuments = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(transfer.tryUpload).mockReset();
  vi.mocked(transfer.forceUpload).mockReset();
  vi.mocked(transfer.fetchRemote).mockReset();
  vi.clearAllMocks();
  await rm(dir, { recursive: true, force: true });
  await rm(storageDir, { recursive: true, force: true });
});

describe('writeLocal', () => {
  it('writes the file and moves the base', async () => {
    const a = makeApp();
    await writeLocal(a, 'a.txt', uri, Buffer.from('remote'), { stat, data: Buffer.from('remote') });
    expect(await readFile(file, 'utf8')).toBe('remote');
    expect(a.ctx.bases.set).toHaveBeenCalledOnce();
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('a write that fails halfway leaves the old file, the old base and no temp file', async () => {
    const a = makeApp();
    vi.spyOn(ws.fs, 'writeFile').mockImplementation(async (u: any, c: any) => {
      await writeFile(u.fsPath, Buffer.from(c).subarray(0, 2)); // disk full หลังเขียนได้ 2 byte
      throw new Error('ENOSPC');
    });
    await expect(writeLocal(a, 'a.txt', uri, Buffer.from('remote'), { stat, data: Buffer.from('remote') })).rejects.toThrow('ENOSPC');
    expect(await readFile(file, 'utf8')).toBe('local\n');
    expect(a.ctx.bases.set).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('refuses to overwrite an unsaved editor', async () => {
    const a = makeApp();
    ws.textDocuments = [{ uri, isDirty: true }];
    await expect(writeLocal(a, 'a.txt', uri, Buffer.from('remote'), { stat, data: Buffer.from('remote') })).rejects.toBeInstanceOf(DirtyError);
    expect(await readFile(file, 'utf8')).toBe('local\n');
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('safeWriteLocalFile does not call vscode.workspace.fs.rename, retries transient Windows EPERM/EBUSY, and falls back in-place without losing file', async () => {
    const vsRename = vi.spyOn(ws.fs, 'rename');
    const noSleep = async () => {};

    // 1. Transient EBUSY succeeds on retry without calling vscode.workspace.fs.rename
    let attempts = 0;
    const { rename: realRename } = await import('node:fs/promises');
    await safeWriteLocalFile(
      uri,
      Buffer.from('retried'),
      undefined,
      async (from, to) => {
        if (++attempts <= 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        await realRename(from, to);
      },
      noSleep,
    );
    expect(attempts).toBe(3);
    expect(vsRename).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('retried');
    expect(await readdir(dir)).toEqual(['a.txt']);

    // 2. Persistent EPERM falls back to in-place writeFile without ever deleting the original file
    await safeWriteLocalFile(
      uri,
      Buffer.from('in-place'),
      undefined,
      async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      noSleep,
    );
    expect(vsRename).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('in-place');
    expect(await readdir(dir)).toEqual(['a.txt']);

    // 3. Even if rename AND in-place write both fail, original file stays intact and temp file is removed
    const origWrite = ws.fs.writeFile.bind(ws.fs);
    vi.spyOn(ws.fs, 'writeFile').mockImplementation(async (u: any, c: any) => {
      if (u.fsPath === file) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return origWrite(u, c);
    });
    await expect(
      safeWriteLocalFile(
        uri,
        Buffer.from('should-fail'),
        undefined,
        async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
        noSleep,
      ),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(await readFile(file, 'utf8')).toBe('in-place');
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('sameUri compares file paths case-insensitively on win32 and case-sensitively on linux', () => {
    const upper = vscode.Uri.file('C:\\Proj\\Index.php');
    const lower = vscode.Uri.file('c:\\proj\\index.php');
    expect(sameUri(upper, lower, 'win32')).toBe(true);
    expect(sameUri(upper, lower, 'linux')).toBe(false);
    expect(sameUri(vscode.Uri.from({ scheme: 'team-sftp-diff', path: '/a' }), vscode.Uri.file('/a'), 'win32')).toBe(false);
  });
});

describe('mergeFlow', () => {
  it('puts the file back in pending when the editor became dirty before the merge was written', async () => {
    const a = makeApp();
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('theirs\n') });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValue('Merge');
    const read = ws.fs.readFile;
    let n = 0;
    vi.spyOn(ws.fs, 'readFile').mockImplementation(async (u: any) => {
      if (++n === 2) ws.textDocuments = [{ uri, isDirty: true }]; // user พิมพ์ระหว่าง merge
      return read(u);
    });
    await expect(uploadFlow(a, 'a.txt', uri, true)).rejects.toBeInstanceOf(DirtyError);
    expect(a.pending.has('a.txt')).toBe(true);
    expect(a.refreshStatus).toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('local\n');
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('clean merge writes merged content and re-uploads without self-deadlock', async () => {
    const a = makeApp();
    await writeFile(file, 'A\nb\nc');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb\nc'));
    vi.mocked(transfer.tryUpload)
      .mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('a\nb\nC') })
      .mockResolvedValueOnce({ kind: 'uploaded' });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValue('Merge');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(await readFile(file, 'utf8')).toBe('A\nb\nC');
    expect(transfer.tryUpload).toHaveBeenCalledTimes(2);
    expect(vi.mocked(transfer.tryUpload).mock.calls[1][2].toString()).toBe('A\nb\nC');
    expect(a.pending.has('a.txt')).toBe(false);
    expect(a.unsent.has('a.txt')).toBe(false);
    expect(busy('a.txt')).toBe(false);
  });

  it('re-upload after clean merge still prompts if remote changed again during merge', async () => {
    const a = makeApp({ prompting: new Set() });
    await writeFile(file, 'A\nb\nc');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb\nc'));
    vi.mocked(transfer.tryUpload)
      .mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('a\nb\nC') })
      .mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'carol' }, remoteStat: { mtime: 2, size: 5 }, remoteContent: Buffer.from('a\nb\nD') });
    const warn = vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('Merge')
      .mockResolvedValueOnce('ยกเลิก');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(warn).toHaveBeenCalledTimes(2);
    expect(a.pending.has('a.txt')).toBe(true);
    expect(a.prompting!.has('a.txt')).toBe(false);
  });

  it('merge with conflict markers moves file out of pending into unsent and keeps it unsent until markers are removed', async () => {
    const a = makeApp();
    await writeFile(file, 'X\nb');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb'));
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({
      kind: 'conflict',
      decision: { kind: 'conflict', reason: 'changed', user: 'bob' },
      remoteStat: stat,
      remoteContent: Buffer.from('Y\nb'),
    });
    const warn = vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('Merge');
    const err = vi.spyOn(win, 'showErrorMessage');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(await readFile(file, 'utf8')).toBe('<<<<<<< ของคุณ\nX\n=======\nY\n>>>>>>> bob\nb');
    expect(a.pending.has('a.txt')).toBe(false);
    expect(a.unsent.has('a.txt')).toBe(true);
    expect(a.refreshStatus).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('มีบรรทัดที่ชนกัน'));

    // save ขณะยังมี marker: บล็อกการอัปโหลดและยังคงอยู่ใน unsent
    a.unsent.delete('a.txt');
    vi.mocked(a.refreshStatus).mockClear();
    await uploadFlow(a, 'a.txt', uri, false);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('conflict marker'));
    expect(a.unsent.has('a.txt')).toBe(true);
    expect(a.refreshStatus).toHaveBeenCalled();
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1);

    // แก้ marker ออกแล้ว save: uploadOnSave อัปโหลดได้ทันทีเพราะไม่อยู่ใน pending
    await writeFile(file, 'XY\nb');
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({ kind: 'uploaded' });
    await uploadFlow(a, 'a.txt', uri, false);
    expect(transfer.tryUpload).toHaveBeenCalledTimes(2);
    expect(a.unsent.has('a.txt')).toBe(false);
  });

  it('noBase merge (bases.content undefined) uses 2-way merge so only differing lines conflict', async () => {
    const a = makeApp();
    await writeFile(file, 'line1\nours\nline3');
    a.ctx.bases.content.mockResolvedValue(undefined);
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({
      kind: 'conflict',
      decision: { kind: 'conflict', reason: 'noBase', user: 'bob' },
      remoteStat: stat,
      remoteContent: Buffer.from('line1\ntheirs\nline3'),
    });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('Merge');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(await readFile(file, 'utf8')).toBe('line1\n<<<<<<< ของคุณ\nours\n=======\ntheirs\n>>>>>>> bob\nline3');
    expect(a.pending.has('a.txt')).toBe(false);
    expect(a.unsent.has('a.txt')).toBe(true);
  });
});

const conflict = () => vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('theirs\n') });

describe('uploadFlow', () => {
  it('a conflict is in pending while the prompt is showing (a toast that hides itself still leaves it in the status bar)', async () => {
    const a = makeApp();
    conflict();
    let pendingAtPrompt: boolean | undefined;
    vi.spyOn(win, 'showWarningMessage').mockImplementation(async () => { pendingAtPrompt = a.pending.has('a.txt'); return undefined; });
    await uploadFlow(a, 'a.txt', uri, true);
    expect(pendingAtPrompt).toBe(true);
    expect(a.pending.has('a.txt')).toBe(true);
  });

  it('releases serial lock while conflict toast is open so downloadFlow does not deadlock', async () => {
    const a = makeApp({ prompting: new Set() });
    conflict();
    let resolveToast!: (v: string | undefined) => void;
    let busyAtPrompt: boolean | undefined;
    vi.spyOn(win, 'showWarningMessage').mockImplementationOnce(() => {
      busyAtPrompt = busy('a.txt');
      return new Promise<string | undefined>(r => { resolveToast = r; });
    });
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('theirs\n') });
    a.ctx.bases.get.mockResolvedValue({ mtime: 1, size: 6, hash: sha1(Buffer.from('local\n')) });

    const upPromise = uploadFlow(a, 'a.txt', uri, true);
    // รอให้ toast เปิด
    await vi.waitFor(() => expect(resolveToast).toBeTypeOf('function'));
    expect(busyAtPrompt).toBe(false);
    expect(busy('a.txt')).toBe(false);
    expect(a.prompting!.has('a.txt')).toBe(true);

    // ระหว่าง toast เปิดอยู่ สามารถ downloadFlow ของไฟล์เดียวกันได้โดยไม่ deadlock
    await downloadFlow(a, 'a.txt', uri);
    expect(await readFile(file, 'utf8')).toBe('theirs\n');
    expect(a.pending.has('a.txt')).toBe(false);

    // ปิด toast แล้ว prompting ถูกลบออกใน finally
    resolveToast('ยกเลิก');
    await upPromise;
    expect(a.prompting!.has('a.txt')).toBe(false);
  });

  it('prevents duplicate concurrent conflict prompts for the same file (with or without explicit prompting Set)', async () => {
    const a = makeApp(); // ไม่มี prompting → ใช้ WeakMap fallback
    conflict();
    let resolveToast!: (v: string | undefined) => void;
    const warn = vi.spyOn(win, 'showWarningMessage').mockImplementation(() => new Promise<string | undefined>(r => { resolveToast = r; }));

    const p1 = uploadFlow(a, 'a.txt', uri, true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));

    // เรียกซ้ำระหว่าง toast แรกยังเปิดอยู่ ต้องไม่เปิด toast ที่สอง
    await uploadFlow(a, 'a.txt', uri, true);
    expect(warn).toHaveBeenCalledTimes(1);

    resolveToast('ยกเลิก');
    await p1;

    // หลังปิด toast แรกแล้ว ต้องถามใหม่ได้
    warn.mockResolvedValueOnce('ยกเลิก');
    await uploadFlow(a, 'a.txt', uri, true);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('a failed upload is remembered as unsent until an upload succeeds', async () => {
    const a = makeApp();
    vi.mocked(transfer.tryUpload).mockRejectedValueOnce(new Error('offline'));
    await expect(uploadFlow(a, 'a.txt', uri, false)).rejects.toThrow('offline');
    expect(a.unsent.has('a.txt')).toBe(true);
    expect(a.refreshStatus).toHaveBeenCalled();
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({ kind: 'uploaded' });
    await uploadFlow(a, 'a.txt', uri, false);
    expect(a.unsent.has('a.txt')).toBe(false);
  });

  it('overwrite uploads the file as it is on disk when confirmed, not as it was when the conflict was found', async () => {
    const a = makeApp();
    conflict();
    vi.mocked(transfer.forceUpload).mockResolvedValue({ kind: 'uploaded' });
    vi.spyOn(win, 'showWarningMessage').mockImplementation(async (...[, opts]: any[]) => {
      if (typeof opts === 'object') { await writeFile(file, 'newer\n'); return 'เขียนทับ'; } // modal ยืนยัน: ระหว่างนั้น save เพิ่ม
      return 'เขียนทับ';
    });
    await uploadFlow(a, 'a.txt', uri, true);
    expect(vi.mocked(transfer.forceUpload).mock.calls[0][2].toString()).toBe('newer\n');
    expect(a.pending.has('a.txt')).toBe(false);
  });

  it('teammate uploads again while the overwrite dialog is open → asks again with the new version, both versions backed up', async () => {
    const save = vi.fn(async () => ({}));
    const a = makeApp({ backups: { save } as unknown as BackupSink });
    const found = (data: string, mtime: number) => ({
      kind: 'conflict' as const,
      decision: { kind: 'conflict' as const, reason: 'changed' as const, user: 'Somchai' },
      remoteStat: { mtime, size: data.length },
      remoteContent: Buffer.from(data),
    });
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce(found('v1', 1)).mockResolvedValueOnce(found('v2', 2));
    vi.mocked(transfer.forceUpload).mockRejectedValueOnce(new transfer.RaceError('changed')).mockResolvedValueOnce({ kind: 'uploaded' });
    const warn = vi.spyOn(win, 'showWarningMessage').mockResolvedValue('เขียนทับ');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(warn).toHaveBeenCalledTimes(4); // (แจ้ง conflict + ยืนยัน) × 2 เวอร์ชัน
    expect(vi.mocked(transfer.forceUpload).mock.calls.map(c => c[3]?.data.toString())).toEqual(['v1', 'v2']);
    expect(save.mock.calls.map((c: any[]) => c[1].toString())).toEqual(['v1', 'v2']);
    expect(a.pending.has('a.txt')).toBe(false);
  });

  it('overwrite refuses an unsaved editor and keeps the file pending', async () => {
    const a = makeApp();
    conflict();
    vi.spyOn(win, 'showWarningMessage').mockImplementation(async (...[, opts]: any[]) => {
      if (typeof opts === 'object') { ws.textDocuments = [{ uri, isDirty: true }]; return 'เขียนทับ'; }
      return 'เขียนทับ';
    });
    await uploadFlow(a, 'a.txt', uri, true);
    expect(transfer.forceUpload).not.toHaveBeenCalled();
    expect(a.pending.has('a.txt')).toBe(true);
  });

  it('deleted conflict uses re-upload modal wording and confirms with อัปโหลดใหม่', async () => {
    const a = makeApp();
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'conflict', decision: { kind: 'conflict', reason: 'deleted' } });
    vi.mocked(transfer.forceUpload).mockResolvedValue({ kind: 'uploaded' });
    const statusBar = vi.spyOn(win, 'setStatusBarMessage');
    const warn = vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('อัปโหลดใหม่')
      .mockResolvedValueOnce(undefined) // ยกเลิก modal → วนกลับไปถามใหม่
      .mockResolvedValueOnce('อัปโหลดใหม่')
      .mockResolvedValueOnce('อัปโหลดใหม่');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(warn).toHaveBeenNthCalledWith(
      2,
      'ยืนยันอัปโหลด a.txt ใหม่?',
      { modal: true, detail: 'ไฟล์นี้ถูกลบออกจากเซิร์ฟเวอร์แล้ว จะอัปโหลดไฟล์ในเครื่องขึ้นไปสร้างใหม่' },
      'อัปโหลดใหม่',
    );
    expect(transfer.forceUpload).toHaveBeenCalledOnce();
    expect(a.pending.has('a.txt')).toBe(false);
    expect(statusBar).toHaveBeenCalledWith('$(check) อัปโหลด a.txt', 3000);
  });

  it('forceUpload metaFailed warns the user instead of showing silent success', async () => {
    const a = makeApp();
    conflict();
    vi.mocked(transfer.forceUpload).mockResolvedValue({ kind: 'uploaded', metaFailed: true });
    const statusBar = vi.spyOn(win, 'setStatusBarMessage');
    const warn = vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('เขียนทับ')
      .mockResolvedValueOnce('เขียนทับ');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(warn).toHaveBeenLastCalledWith('อัปโหลด a.txt แล้ว แต่บันทึกชื่อผู้แก้ไม่สำเร็จ');
    expect(statusBar).not.toHaveBeenCalledWith(expect.stringContaining('$(check)'), expect.anything());
    expect(a.pending.has('a.txt')).toBe(false);
  });

  it('clicking ดู diff calls showDiff outside serial lock and re-prompts', async () => {
    const diffUri = vi.fn((rel: string) => vscode.Uri.file(`/diff/${rel}`));
    const a = makeApp({ diffUri });
    conflict();
    let busyDuringDiff: boolean | undefined;
    const exec = vi.spyOn(cmds, 'executeCommand').mockImplementation(async () => { busyDuringDiff = busy('a.txt'); });
    const warn = vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('ดู diff')
      .mockResolvedValueOnce('ยกเลิก');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(busyDuringDiff).toBe(false);
    expect(diffUri).toHaveBeenCalledWith('a.txt', 'theirs\n');
    expect(exec).toHaveBeenCalledWith('vscode.diff', expect.anything(), uri, 'a.txt (เซิร์ฟเวอร์ ↔ ของคุณ)');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('downloadFlow', () => {
  it('writes directly when local matches base without showing confirmation modal', async () => {
    const a = makeApp();
    a.pending.add('a.txt');
    a.ctx.bases.get.mockResolvedValue({ mtime: 1, size: 6, hash: sha1(Buffer.from('local\n')) });
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    const warn = vi.spyOn(win, 'showWarningMessage');

    await downloadFlow(a, 'a.txt', uri);

    expect(warn).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('remote\n');
    expect(a.pending.has('a.txt')).toBe(false);
    expect(a.refreshStatus).toHaveBeenCalled();
  });

  it('releases serial lock while confirmation modal is open and writes after confirmation', async () => {
    const a = makeApp();
    a.pending.add('a.txt');
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    let busyAtModal: boolean | undefined;
    vi.spyOn(win, 'showWarningMessage').mockImplementationOnce(async () => {
      busyAtModal = busy('a.txt');
      return 'ดาวน์โหลดทับ';
    });

    await downloadFlow(a, 'a.txt', uri);

    expect(busyAtModal).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('remote\n');
    expect(a.pending.has('a.txt')).toBe(false);
    expect(a.refreshStatus).toHaveBeenCalled();
  });

  it('re-checks isDirty after confirmation modal so an editor dirtied mid-modal is not overwritten', async () => {
    const a = makeApp();
    a.pending.add('a.txt');
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    const warn = vi.spyOn(win, 'showWarningMessage').mockImplementationOnce(async () => {
      ws.textDocuments = [{ uri, isDirty: true }]; // พิมพ์ระหว่างเปิด modal
      return 'ดาวน์โหลดทับ';
    });

    await downloadFlow(a, 'a.txt', uri);

    expect(await readFile(file, 'utf8')).toBe('local\n');
    expect(a.pending.has('a.txt')).toBe(true);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('ยังไม่ได้ save'));
  });

  it('aborts cleanly if editor is already dirty or user cancels overwrite modal', async () => {
    const a = makeApp();
    ws.textDocuments = [{ uri, isDirty: true }];
    const warn = vi.spyOn(win, 'showWarningMessage');
    await downloadFlow(a, 'a.txt', uri);
    expect(transfer.fetchRemote).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ยังไม่ได้ save'));

    ws.textDocuments = [];
    a.pending.add('a.txt');
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    warn.mockResolvedValueOnce(undefined);
    await downloadFlow(a, 'a.txt', uri);
    expect(await readFile(file, 'utf8')).toBe('local\n');
    expect(a.pending.has('a.txt')).toBe(true);
  });

  it('shows notification progress while downloading and notifies on completion (and not on cancel/error)', async () => {
    const a = makeApp();
    a.ctx.bases.get.mockResolvedValue({ mtime: 1, size: 6, hash: sha1(Buffer.from('local\n')) });
    vi.mocked(transfer.fetchRemote).mockResolvedValue({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    const progress = vi.spyOn(win, 'withProgress');
    const info = vi.spyOn(win, 'showInformationMessage');
    const spinDispose = vi.fn();
    const status = vi.spyOn(win, 'setStatusBarMessage').mockReturnValue({ dispose: spinDispose });

    await downloadFlow(a, 'a.txt', uri);

    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({ location: vscode.ProgressLocation.Notification, title: 'Team SFTP: กำลังดาวน์โหลด a.txt…' }),
      expect.any(Function),
    );
    expect(spinDispose).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledWith('$(check) ดาวน์โหลด a.txt เสร็จแล้ว', 5000);
    expect(info).toHaveBeenCalledWith('Team SFTP: ดาวน์โหลด a.txt เสร็จแล้ว');

    info.mockClear();
    vi.mocked(transfer.fetchRemote).mockRejectedValueOnce(new Error('timeout'));
    await expect(downloadFlow(a, 'a.txt', uri)).rejects.toThrow('timeout');
    expect(info).not.toHaveBeenCalled();
  });
});

describe('showDiff', () => {
  it('uses diffUri callback when provided without writing temp files to storageDir', async () => {
    const left = vscode.Uri.file('/virtual/a.txt');
    const diffUri = vi.fn(() => left);
    const a = makeApp({ diffUri });
    const exec = vi.spyOn(cmds, 'executeCommand').mockResolvedValue(undefined);

    await showDiff(a, 'a.txt', uri, Buffer.from('remote\n'));

    expect(diffUri).toHaveBeenCalledWith('a.txt', 'remote\n');
    expect(exec).toHaveBeenCalledWith('vscode.diff', left, uri, 'a.txt (เซิร์ฟเวอร์ ↔ ของคุณ)');
    expect(await readdir(storageDir)).toEqual([]);
  });

  describe('TIS-620 file', () => {
    const tis = Buffer.from([0xcb, 0xd1, 0xc7, 0xa2, 0xe9, 0xcd]); // หัวข้อ
    const open = async (encoding: string | undefined) => {
      await writeFile(uri.fsPath, tis);
      ws.openTextDocument = vi.fn(async () => ({ encoding }));
      ws.decode = vi.fn(async () => 'decoded by VS Code');
      const diffUri = vi.fn((rel: string, _text: string) => vscode.Uri.file(`/virtual/${rel}`));
      const exec = vi.spyOn(cmds, 'executeCommand').mockResolvedValue(undefined);
      await showDiff(makeApp({ diffUri }), 'a.txt', uri, tis);
      return { diffUri, right: exec.mock.calls[0][2] as vscode.Uri };
    };

    it.each(['utf8', undefined])('editor encoding %s → both sides readable Thai, ours read-only', async encoding => {
      const { diffUri, right } = await open(encoding);
      expect(diffUri.mock.calls).toEqual([['a.txt', 'หัวข้อ'], ['.team-sftp-local/a.txt', 'หัวข้อ']]);
      expect(right.path).toBe('/virtual/.team-sftp-local/a.txt');
    });

    it('files.encoding already set → server side uses the same encoding, ours stays editable', async () => {
      const { diffUri, right } = await open('windows874');
      expect(ws.decode).toHaveBeenCalledWith(tis, { encoding: 'windows874' });
      expect(diffUri.mock.calls).toEqual([['a.txt', 'decoded by VS Code']]);
      expect(right).toBe(uri);
    });
  });

  it('falls back to storageDir/remote-view temp file when diffUri is absent', async () => {
    const a = makeApp();
    const exec = vi.spyOn(cmds, 'executeCommand').mockResolvedValue(undefined);

    await showDiff(a, 'sub/a.txt', uri, Buffer.from('remote\n'));

    expect(exec).toHaveBeenCalledOnce();
    const [cmd, leftUri, rightUri, title] = exec.mock.calls[0];
    expect(cmd).toBe('vscode.diff');
    expect(rightUri).toBe(uri);
    expect(title).toBe('sub/a.txt (เซิร์ฟเวอร์ ↔ ของคุณ)');
    expect(await readFile((leftUri as vscode.Uri).fsPath, 'utf8')).toBe('remote\n');
  });
});

function makeCfg(extra: Record<string, unknown> = {}): App['cfg'] {
  return {
    protocol: 'sftp',
    secure: true,
    host: 'prod.example.com',
    port: 22,
    username: 'deploy',
    remotePath: '/var/www',
    uploadOnSave: true,
    ignore: [],
    ...extra,
  } as App['cfg'];
}

function makeBackups(): BackupSink & { save: ReturnType<typeof vi.fn> } {
  return {
    save: vi.fn(async () => ({})),
    list: vi.fn(async () => []),
    read: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => []),
  };
}

describe('confirmProductionUpload & confirmUpload guard', () => {
  it('returns true immediately without prompting when confirmUpload is not enabled', async () => {
    const a = makeApp({ cfg: makeCfg({ confirmUpload: false }) });
    const warn = vi.spyOn(win, 'showWarningMessage');
    expect(await confirmProductionUpload(a, 'a.txt')).toBe(true);
    expect(warn).not.toHaveBeenCalled();

    const aNoCfg = makeApp();
    expect(await confirmProductionUpload(aNoCfg, 'a.txt')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('shows modal with [profile] host when profile is set, and plain host when omitted', async () => {
    const warn = vi.spyOn(win, 'showWarningMessage').mockResolvedValue('อัปโหลด');
    const aWithProfile = makeApp({ cfg: makeCfg({ profile: 'production', confirmUpload: true }) });
    expect(await confirmProductionUpload(aWithProfile, '3 ไฟล์')).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'ยืนยันอัปโหลด 3 ไฟล์ ไปยัง [production] prod.example.com?',
      { modal: true, detail: 'โปรไฟล์นี้เปิด confirmUpload เพื่อป้องกันการอัปโหลดผิดเซิร์ฟเวอร์' },
      'อัปโหลด',
    );

    warn.mockResolvedValueOnce(undefined);
    const aNoProfile = makeApp({ cfg: makeCfg({ confirmUpload: true }) });
    expect(await confirmProductionUpload(aNoProfile, 'a.txt')).toBe(false);
    expect(warn).toHaveBeenLastCalledWith(
      'ยืนยันอัปโหลด a.txt ไปยัง prod.example.com?',
      { modal: true, detail: 'โปรไฟล์นี้เปิด confirmUpload เพื่อป้องกันการอัปโหลดผิดเซิร์ฟเวอร์' },
      'อัปโหลด',
    );
  });

  it('prompts outside serial lock, cancels cleanly without calling tryUpload or adding to unsent', async () => {
    const logs: string[] = [];
    const a = makeApp({ cfg: makeCfg({ profile: 'prod', confirmUpload: true }), log: l => logs.push(l) });
    let busyAtModal: boolean | undefined;
    vi.spyOn(win, 'showWarningMessage').mockImplementationOnce(async () => {
      busyAtModal = busy('a.txt');
      return undefined;
    });

    await uploadFlow(a, 'a.txt', uri, true);

    expect(busyAtModal).toBe(false);
    expect(busy('a.txt')).toBe(false);
    expect(transfer.tryUpload).not.toHaveBeenCalled();
    expect(a.unsent.has('a.txt')).toBe(false);
    expect(logs).toContain('UPLOAD CANCELLED a.txt (confirmUpload)');
  });

  it('uploads when confirmed and bypasses modal when skipConfirm is true', async () => {
    const a = makeApp({ cfg: makeCfg({ profile: 'prod', confirmUpload: true }) });
    const warn = vi.spyOn(win, 'showWarningMessage').mockResolvedValue('อัปโหลด');
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });

    await uploadFlow(a, 'a.txt', uri, true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1);

    // skipConfirm = true bypasses modal completely
    warn.mockClear();
    await uploadFlow(a, 'a.txt', uri, true, true);
    expect(warn).not.toHaveBeenCalled();
    expect(transfer.tryUpload).toHaveBeenCalledTimes(2);
  });

  it('checks pending (!interactive) and conflict markers before showing confirmUpload modal', async () => {
    const a = makeApp({ cfg: makeCfg({ profile: 'prod', confirmUpload: true }) });
    const warn = vi.spyOn(win, 'showWarningMessage');
    const err = vi.spyOn(win, 'showErrorMessage');

    // Non-interactive save on already-pending file skips without prompting
    a.pending.add('a.txt');
    await uploadFlow(a, 'a.txt', uri, false);
    expect(warn).not.toHaveBeenCalled();
    expect(transfer.tryUpload).not.toHaveBeenCalled();

    // File with conflict markers errors & adds to unsent without prompting confirmUpload
    a.pending.delete('a.txt');
    await writeFile(file, '<<<<<<< ของคุณ\nA\n=======\nB\n>>>>>>> bob\n');
    await uploadFlow(a, 'a.txt', uri, true);
    expect(warn).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringContaining('conflict marker'));
    expect(a.unsent.has('a.txt')).toBe(true);
    expect(transfer.tryUpload).not.toHaveBeenCalled();
  });

  it('clean merge re-upload still prompts confirmUpload when enabled', async () => {
    const logs: string[] = [];
    const a = makeApp({ cfg: makeCfg({ profile: 'prod', confirmUpload: true }), log: l => logs.push(l) });
    await writeFile(file, 'A\nb\nc');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb\nc'));
    vi.mocked(transfer.tryUpload)
      .mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('a\nb\nC') })
      .mockResolvedValueOnce({ kind: 'uploaded' });
    const warn = vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('อัปโหลด') // initial confirmUpload
      .mockResolvedValueOnce('Merge') // conflict choice
      .mockResolvedValueOnce(undefined); // cancel post-merge confirmUpload

    await uploadFlow(a, 'a.txt', uri, true);

    expect(warn).toHaveBeenCalledTimes(3);
    expect(await readFile(file, 'utf8')).toBe('A\nb\nC');
    expect(transfer.tryUpload).toHaveBeenCalledTimes(1); // did not re-upload when post-merge confirm was cancelled
    expect(logs).toContain('MERGE a.txt (clean)');
    expect(logs).toContain('UPLOAD CANCELLED a.txt (confirmUpload)');
  });
});

describe('auto-backup (a.backups)', () => {
  it('saves prevBase on normal upload when content differs', async () => {
    const backups = makeBackups();
    const a = makeApp({ backups });
    a.ctx.bases.content.mockResolvedValue(Buffer.from('previous-server\n'));
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });

    await uploadFlow(a, 'a.txt', uri, true);

    expect(backups.save).toHaveBeenCalledOnce();
    expect(backups.save).toHaveBeenCalledWith('a.txt', Buffer.from('previous-server\n'), { reason: 'upload' });
  });

  it('skips backup on normal upload when prevBase is identical to local or missing', async () => {
    const backups = makeBackups();
    const a = makeApp({ backups });
    a.ctx.bases.content.mockResolvedValue(Buffer.from('local\n'));
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });

    await uploadFlow(a, 'a.txt', uri, true);
    expect(backups.save).not.toHaveBeenCalled();

    a.ctx.bases.content.mockResolvedValue(undefined);
    await uploadFlow(a, 'a.txt', uri, true);
    expect(backups.save).not.toHaveBeenCalled();
  });

  it('ignores backup errors so upload still succeeds', async () => {
    const backups = makeBackups();
    backups.save.mockRejectedValue(new Error('disk full'));
    const a = makeApp({ backups });
    a.ctx.bases.content.mockResolvedValue(Buffer.from('old\n'));
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'uploaded' });

    await expect(uploadFlow(a, 'a.txt', uri, true)).resolves.toBeUndefined();
    expect(backups.save).toHaveBeenCalledOnce();
    expect(a.unsent.has('a.txt')).toBe(false);
  });

  it('saves theirs with reason overwrite and user BEFORE forceUpload, and ignores backup errors', async () => {
    const order: string[] = [];
    const backups = makeBackups();
    backups.save.mockImplementation(async () => {
      order.push('backup');
      throw new Error('backup failed');
    });
    const a = makeApp({ backups });
    conflict();
    vi.mocked(transfer.forceUpload).mockImplementation(async () => {
      order.push('forceUpload');
      return { kind: 'uploaded' };
    });
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('เขียนทับ')
      .mockResolvedValueOnce('เขียนทับ');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(order).toEqual(['backup', 'forceUpload']);
    expect(backups.save).toHaveBeenCalledWith('a.txt', Buffer.from('theirs\n'), { reason: 'overwrite', user: 'bob' });
    expect(a.pending.has('a.txt')).toBe(false);
  });

  it('does not call backups.save when conflict reason is deleted (no remote content)', async () => {
    const backups = makeBackups();
    const a = makeApp({ backups });
    vi.mocked(transfer.tryUpload).mockResolvedValue({ kind: 'conflict', decision: { kind: 'conflict', reason: 'deleted' } });
    vi.mocked(transfer.forceUpload).mockResolvedValue({ kind: 'uploaded' });
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('อัปโหลดใหม่')
      .mockResolvedValueOnce('อัปโหลดใหม่');

    await uploadFlow(a, 'a.txt', uri, true);

    expect(backups.save).not.toHaveBeenCalled();
    expect(transfer.forceUpload).toHaveBeenCalledOnce();
  });
});

describe('structured transfer logging (a.log)', () => {
  it('logs UPLOAD OK (with and without metaFailed) and UPLOAD FAIL', async () => {
    const logs: string[] = [];
    const a = makeApp({ log: l => logs.push(l) });

    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({ kind: 'uploaded' });
    await uploadFlow(a, 'a.txt', uri, true);
    expect(logs.at(-1)).toMatch(/^UPLOAD OK a\.txt \(\d+ms\)$/);

    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({ kind: 'uploaded', metaFailed: true });
    await uploadFlow(a, 'a.txt', uri, true);
    expect(logs.at(-1)).toMatch(/^UPLOAD OK a\.txt \(\d+ms\) \[meta failed\]$/);

    vi.mocked(transfer.tryUpload).mockRejectedValueOnce(new Error('offline'));
    await expect(uploadFlow(a, 'a.txt', uri, true)).rejects.toThrow('offline');
    expect(logs.at(-1)).toMatch(/^UPLOAD FAIL a\.txt \(\d+ms\): offline$/);
  });

  it('logs CONFLICT, OVERWRITE OK, and OVERWRITE FAIL', async () => {
    const logs: string[] = [];
    const a = makeApp({ log: l => logs.push(l) });

    conflict();
    vi.mocked(transfer.forceUpload).mockResolvedValueOnce({ kind: 'uploaded', metaFailed: true });
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('เขียนทับ')
      .mockResolvedValueOnce('เขียนทับ');
    await uploadFlow(a, 'a.txt', uri, true);

    expect(logs[0]).toBe('CONFLICT a.txt (changed by bob)');
    expect(logs[1]).toMatch(/^OVERWRITE OK a\.txt \(\d+ms\) \[meta failed\]$/);

    logs.length = 0;
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'deleted' } });
    vi.mocked(transfer.forceUpload).mockRejectedValueOnce(new Error('denied'));
    vi.spyOn(win, 'showWarningMessage')
      .mockResolvedValueOnce('อัปโหลดใหม่')
      .mockResolvedValueOnce('อัปโหลดใหม่');
    await expect(uploadFlow(a, 'a.txt', uri, true)).rejects.toThrow('denied');

    expect(logs[0]).toBe('CONFLICT a.txt (deleted)');
    expect(logs[1]).toMatch(/^OVERWRITE FAIL a\.txt \(\d+ms\): denied$/);
  });

  it('logs MERGE clean and MERGE markers', async () => {
    const logs: string[] = [];
    const a = makeApp({ log: l => logs.push(l) });

    // Clean merge
    await writeFile(file, 'A\nb\nc');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb\nc'));
    vi.mocked(transfer.tryUpload)
      .mockResolvedValueOnce({ kind: 'conflict', decision: { kind: 'conflict', reason: 'changed', user: 'bob' }, remoteStat: stat, remoteContent: Buffer.from('a\nb\nC') })
      .mockResolvedValueOnce({ kind: 'uploaded' });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('Merge');
    await uploadFlow(a, 'a.txt', uri, true);
    expect(logs).toContain('CONFLICT a.txt (changed by bob)');
    expect(logs).toContain('MERGE a.txt (clean)');
    expect(logs.some(l => /^UPLOAD OK a\.txt \(\d+ms\)$/.test(l))).toBe(true);

    // Markers merge
    logs.length = 0;
    await writeFile(file, 'X\nb');
    a.ctx.bases.content.mockResolvedValue(Buffer.from('a\nb'));
    vi.mocked(transfer.tryUpload).mockResolvedValueOnce({
      kind: 'conflict',
      decision: { kind: 'conflict', reason: 'changed', user: 'bob' },
      remoteStat: stat,
      remoteContent: Buffer.from('Y\nb'),
    });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('Merge');
    await uploadFlow(a, 'a.txt', uri, true);
    expect(logs).toContain('MERGE a.txt (markers)');
  });

  it('logs DOWNLOAD OK (direct and confirmed) and DOWNLOAD FAIL', async () => {
    const logs: string[] = [];
    const a = makeApp({ log: l => logs.push(l) });

    // Direct download
    a.ctx.bases.get.mockResolvedValue({ mtime: 1, size: 6, hash: sha1(Buffer.from('local\n')) });
    vi.mocked(transfer.fetchRemote).mockResolvedValueOnce({ stat: { mtime: 2, size: 7 }, data: Buffer.from('remote\n') });
    await downloadFlow(a, 'a.txt', uri);
    expect(logs.at(-1)).toMatch(/^DOWNLOAD OK a\.txt \(\d+ms\)$/);

    // Confirmed overwrite download
    logs.length = 0;
    a.ctx.bases.get.mockResolvedValue(undefined);
    vi.mocked(transfer.fetchRemote).mockResolvedValueOnce({ stat: { mtime: 3, size: 8 }, data: Buffer.from('remote2\n') });
    vi.spyOn(win, 'showWarningMessage').mockResolvedValueOnce('ดาวน์โหลดทับ');
    await downloadFlow(a, 'a.txt', uri);
    expect(logs.at(-1)).toMatch(/^DOWNLOAD OK a\.txt \(\d+ms\)$/);

    // Failed download
    logs.length = 0;
    vi.mocked(transfer.fetchRemote).mockRejectedValueOnce(new Error('not found'));
    await expect(downloadFlow(a, 'a.txt', uri)).rejects.toThrow('not found');
    expect(logs.at(-1)).toMatch(/^DOWNLOAD FAIL a\.txt \(\d+ms\): not found$/);
  });
});
