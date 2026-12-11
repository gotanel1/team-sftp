import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Minimatch } from 'minimatch';
import type { BaseStore } from './baseStore';
import { Base, FileStat, Meta, isRemoteChanged, sha1 } from './conflict';
import { META_DIR } from './meta';
import { TMP_EXT, type RemoteEntry, type RemoteFs } from './remote';
import type { Ctx } from './transfer';

export type Action = 'upload' | 'download' | 'conflict' | 'deleted' | 'skip';
export type Plan = Record<Action, string[]>;
export interface Entry { rel: string; local?: { hash: string }; remote?: FileStat; base?: Base; meta?: Meta }

export function classify({ local, remote, base, meta }: Entry): Action {
  if (!base) {
    if (local && remote) return 'conflict';
    return local ? 'upload' : remote ? 'download' : 'skip';
  }
  if (!local || !remote) return 'deleted';
  const localChanged = local.hash !== base.hash;
  const remoteChanged = isRemoteChanged(base, remote, meta);
  if (localChanged && remoteChanged) return 'conflict';
  return localChanged ? 'upload' : remoteChanged ? 'download' : 'skip';
}

export function makeIgnore(patterns: string[]): (rel: string) => boolean {
  const matchers = [META_DIR, `*${TMP_EXT}`, ...patterns]
    .map(p => p.replace(/\/+$/, ''))
    .flatMap(p => {
      const anchored = p.startsWith('/');
      const clean = anchored ? p.replace(/^\/+/, '') : p;
      return clean ? [new Minimatch(clean, { dot: true, matchBase: !anchored && !clean.includes('/') })] : [];
    });
  const match = (path: string) => matchers.some(m => m.match(path));
  // ignore โฟลเดอร์ = ignore ทุกอย่างข้างใน: เช็กทุก prefix ของ path ไม่ใช่แค่ตัวไฟล์
  return rel => rel.split('/').some((_, i, s) => match(s.slice(0, i + 1).join('/')));
}

export async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  };
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, worker));
}

export async function walkLocal(
  root: string,
  ignored: (rel: string) => boolean,
  dir = '',
  isCancelled?: () => boolean,
): Promise<string[]> {
  if (isCancelled?.()) return [];
  const out: string[] = [];
  for (const d of await readdir(join(root, dir), { withFileTypes: true })) {
    if (isCancelled?.()) return out;
    const rel = posix.join(dir, d.name);
    if (ignored(rel)) continue;
    if (d.isDirectory()) out.push(...(await walkLocal(root, ignored, rel, isCancelled)));
    else if (d.isFile()) out.push(rel);
  }
  return out;
}

export async function walkRemote(
  remote: RemoteFs,
  ignored: (rel: string) => boolean,
  dir = '',
  out = new Map<string, FileStat>(),
  onError?: (dir: string, err: unknown) => void,
  isCancelled?: () => boolean,
): Promise<Map<string, FileStat>> {
  const walk = async (d: string, isRoot: boolean): Promise<void> => {
    if (isCancelled?.()) return;
    let entries: RemoteEntry[];
    try {
      entries = await remote.list(d);
    } catch (err) {
      if (isRoot || !onError) throw err;
      onError(d, err);
      return;
    }
    for (const e of entries) {
      if (isCancelled?.()) return;
      if (ignored(e.rel)) continue;
      if (e.isDir) await walk(e.rel, false);
      else out.set(e.rel, e.stat);
    }
  };
  await walk(dir, true);
  return out;
}

// shortcut: เทียบแค่ stat ไม่อ่าน meta ทีละไฟล์ (ช้า) ไฟล์ที่จะอัปโหลดยังผ่าน tryUpload ซึ่งเช็ก meta อยู่ดี
export async function buildPlan(
  ctx: Ctx,
  root: string,
  ignored: (rel: string) => boolean,
  onError?: (dir: string, err: unknown) => void,
  isCancelled?: () => boolean,
): Promise<Plan> {
  const plan: Plan = { upload: [], download: [], conflict: [], deleted: [], skip: [] };
  const locals = new Set(await walkLocal(root, ignored, '', isCancelled));
  if (isCancelled?.()) return plan;
  const remotes = await walkRemote(ctx.remote, ignored, '', new Map(), onError, isCancelled);
  if (isCancelled?.()) return plan;
  for (const rel of new Set([...locals, ...remotes.keys()])) {
    if (isCancelled?.()) return plan;
    const local = locals.has(rel) ? { hash: sha1(await readFile(join(root, rel))) } : undefined;
    plan[classify({ rel, local, remote: remotes.get(rel), base: await ctx.bases.get(rel) })].push(rel);
  }
  return plan;
}

export interface LocalChange {
  rel: string;
  kind: 'modified' | 'new';
}

export async function findLocalChanged(
  root: string,
  bases: Pick<BaseStore, 'get'>,
  ignored: (rel: string) => boolean,
  onlyRels?: string[],
  isCancelled?: () => boolean,
): Promise<LocalChange[]> {
  if (isCancelled?.()) return [];
  const rels = onlyRels !== undefined
    ? [...new Set(onlyRels)].filter(rel => rel && !ignored(rel))
    : await walkLocal(root, ignored, '', isCancelled);
  const out: LocalChange[] = [];
  for (const rel of rels) {
    if (isCancelled?.()) return out;
    let data: Buffer;
    try {
      data = await readFile(join(root, rel));
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'EISDIR') continue;
      throw e;
    }
    const localHash = sha1(data);
    const base = await bases.get(rel);
    if (!base) out.push({ rel, kind: 'new' });
    else if (base.hash !== localHash) out.push({ rel, kind: 'modified' });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}
