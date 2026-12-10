import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { minimatch } from 'minimatch';
import { Base, FileStat, Meta, isRemoteChanged, sha1 } from './conflict';
import { META_DIR } from './meta';
import { TMP_EXT, type RemoteFs } from './remote';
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
  const all = [META_DIR, `*${TMP_EXT}`, ...patterns].map(p => p.replace(/\/+$/, ''));
  const match = (path: string) => all.some(p => minimatch(path, p, { dot: true, matchBase: !p.includes('/') }));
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

export async function walkLocal(root: string, ignored: (rel: string) => boolean, dir = ''): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(join(root, dir), { withFileTypes: true })) {
    const rel = posix.join(dir, d.name);
    if (ignored(rel)) continue;
    if (d.isDirectory()) out.push(...(await walkLocal(root, ignored, rel)));
    else if (d.isFile()) out.push(rel);
  }
  return out;
}

export async function walkRemote(remote: RemoteFs, ignored: (rel: string) => boolean, dir = '', out = new Map<string, FileStat>()) {
  for (const e of await remote.list(dir)) {
    if (ignored(e.rel)) continue;
    if (e.isDir) await walkRemote(remote, ignored, e.rel, out);
    else out.set(e.rel, e.stat);
  }
  return out;
}

// shortcut: เทียบแค่ stat ไม่อ่าน meta ทีละไฟล์ (ช้า) ไฟล์ที่จะอัปโหลดยังผ่าน tryUpload ซึ่งเช็ก meta อยู่ดี
export async function buildPlan(ctx: Ctx, root: string, ignored: (rel: string) => boolean): Promise<Plan> {
  const locals = new Set(await walkLocal(root, ignored));
  const remotes = await walkRemote(ctx.remote, ignored);
  const plan: Plan = { upload: [], download: [], conflict: [], deleted: [], skip: [] };
  for (const rel of new Set([...locals, ...remotes.keys()])) {
    const local = locals.has(rel) ? { hash: sha1(await readFile(join(root, rel))) } : undefined;
    plan[classify({ rel, local, remote: remotes.get(rel), base: await ctx.bases.get(rel) })].push(rel);
  }
  return plan;
}
