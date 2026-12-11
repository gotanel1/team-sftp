import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha1 } from './conflict';

export interface BackupEntry {
  id: string;
  rel: string;
  time: number;
  size: number;
  hash: string;
  reason: 'overwrite' | 'upload' | 'download';
  user?: string;
}

const REASONS = new Set<BackupEntry['reason']>(['overwrite', 'upload', 'download']);

const WIN_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function writeAtomic(path: string, data: Buffer | string): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data);
    for (let i = 0; ; i++) {
      try {
        await rename(tmp, path);
        return;
      } catch (e: any) {
        if (!WIN_LOCK_CODES.has(e?.code) || i >= 4) throw e;
        await new Promise(r => setTimeout(r, 30 * (i + 1)));
      }
    }
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function isSafeId(id: string): boolean {
  return id.length > 0 && !/[/\\]/.test(id) && !id.includes('..');
}

function isValidEntry(v: unknown): v is BackupEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    isSafeId(e.id) &&
    typeof e.rel === 'string' &&
    typeof e.time === 'number' &&
    Number.isFinite(e.time) &&
    typeof e.size === 'number' &&
    Number.isFinite(e.size) &&
    typeof e.hash === 'string' &&
    typeof e.reason === 'string' &&
    REASONS.has(e.reason as BackupEntry['reason']) &&
    (e.user === undefined || typeof e.user === 'string')
  );
}

async function readIndex(indexPath: string): Promise<BackupEntry[]> {
  let text: string;
  try {
    text = await readFile(indexPath, 'utf8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isValidEntry) : [];
  } catch (e) {
    if (e instanceof SyntaxError) return [];
    throw e;
  }
}

export class BackupStore {
  private locks = new Map<string, Promise<void>>();

  constructor(private dir: string, private maxPerFile = 10) {}

  private bucketDir(rel: string): string {
    return join(this.dir, sha1(Buffer.from(rel)));
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.locks.set(key, tail);
    tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return next;
  }

  async save(
    rel: string,
    content: Buffer,
    info: { reason: BackupEntry['reason']; user?: string; time?: number },
  ): Promise<BackupEntry> {
    return this.serialize(rel, async () => {
      const hash = sha1(content);
      const existing = await this.list(rel);
      if (existing[0]?.hash === hash) return existing[0];

      const bucket = this.bucketDir(rel);
      await mkdir(bucket, { recursive: true });

      const time = info.time ?? Date.now();
      const id = `${time}-${randomBytes(4).toString('hex')}`;
      const entry: BackupEntry = {
        id,
        rel,
        time,
        size: content.length,
        hash,
        reason: info.reason,
        ...(info.user !== undefined ? { user: info.user } : {}),
      };

      await writeAtomic(join(bucket, `${id}.bin`), content);

      const limit = Math.max(1, Math.floor(this.maxPerFile));
      const all = [entry, ...existing];
      const kept = all.slice(0, limit);
      const dropped = all.slice(limit);

      await writeAtomic(join(bucket, 'index.json'), JSON.stringify(kept));
      await Promise.all(
        dropped
          .filter(e => isSafeId(e.id))
          .map(e => rm(join(bucket, `${e.id}.bin`), { force: true }).catch(() => {})),
      );
      return entry;
    });
  }

  async list(rel: string): Promise<BackupEntry[]> {
    return readIndex(join(this.bucketDir(rel), 'index.json'));
  }

  async read(rel: string, id: string): Promise<Buffer | undefined> {
    if (!isSafeId(id)) return undefined;
    const entries = await this.list(rel);
    const entry = entries.find(e => e.id === id);
    if (!entry) return undefined;
    try {
      const buf = await readFile(join(this.bucketDir(rel), `${id}.bin`));
      return sha1(buf) === entry.hash ? buf : undefined;
    } catch (e: any) {
      if (e?.code === 'ENOENT') return undefined;
      throw e;
    }
  }

  async listFiles(): Promise<{ rel: string; latest: BackupEntry; count: number }[]> {
    let dirents;
    try {
      dirents = await readdir(this.dir, { withFileTypes: true });
    } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw e;
    }
    const out: { rel: string; latest: BackupEntry; count: number }[] = [];
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      const entries = await readIndex(join(this.dir, d.name, 'index.json'));
      if (entries.length > 0) {
        out.push({ rel: entries[0].rel, latest: entries[0], count: entries.length });
      }
    }
    return out.sort((a, b) => b.latest.time - a.latest.time || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  }
}
