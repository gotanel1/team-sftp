import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import * as transfer from '../../src/transfer';
import { App, DirtyError, uploadFlow, writeLocal } from '../../src/ui';

vi.mock('../../src/transfer', async orig => ({ ...(await orig<typeof transfer>()), tryUpload: vi.fn(), forceUpload: vi.fn() }));

const ws = vscode.workspace as any;
const win = vscode.window as any;
const stat = { mtime: 1, size: 6 };
let dir: string;
let file: string;
let uri: vscode.Uri;

function makeApp() {
  const bases = { set: vi.fn(async () => {}), get: vi.fn(async () => undefined), content: vi.fn(async () => Buffer.from('base\n')) };
  return { ctx: { bases, remote: {}, user: 'me' }, pending: new Set<string>(), changed: new Set<string>(), unsent: new Set<string>(), refreshStatus: vi.fn() } as unknown as App & { ctx: { bases: typeof bases } };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'team-sftp-ui-'));
  file = join(dir, 'a.txt');
  await writeFile(file, 'local\n');
  uri = vscode.Uri.file(file);
  ws.textDocuments = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(dir, { recursive: true, force: true });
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
});
