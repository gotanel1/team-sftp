import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import * as transfer from '../../src/transfer';
import { App, DirtyError, uploadFlow, writeLocal } from '../../src/ui';

vi.mock('../../src/transfer', async orig => ({ ...(await orig<typeof transfer>()), tryUpload: vi.fn() }));

const ws = vscode.workspace as any;
const win = vscode.window as any;
const stat = { mtime: 1, size: 6 };
let dir: string;
let file: string;
let uri: vscode.Uri;

function makeApp() {
  const bases = { set: vi.fn(async () => {}), get: vi.fn(async () => undefined), content: vi.fn(async () => Buffer.from('base\n')) };
  return { ctx: { bases, remote: {}, user: 'me' }, pending: new Set<string>(), changed: new Set<string>(), refreshStatus: vi.fn() } as unknown as App & { ctx: { bases: typeof bases } };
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
