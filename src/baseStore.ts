import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Base, FileStat, sha1 } from './conflict';

async function readOrUndefined<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (e: any) {
    if (e?.code === 'ENOENT') return undefined;
    throw e;
  }
}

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

export class BaseStore {
  constructor(private dir: string) {}

  private file(rel: string, ext: string) {
    return join(this.dir, sha1(Buffer.from(rel)) + ext);
  }

  get(rel: string): Promise<Base | undefined> {
    return readOrUndefined(async () => {
      const text = await readFile(this.file(rel, '.json'), 'utf8');
      try {
        return JSON.parse(text);
      } catch (e) {
        // json เสีย (เช่นเขียนไม่จบ) ถือว่าไม่มี base → noBase ซึ่งเป็น conflict จึงปลอดภัย
        if (e instanceof SyntaxError) return undefined;
        throw e;
      }
    });
  }

  async content(rel: string): Promise<Buffer | undefined> {
    const base = await this.get(rel);
    if (!base) return undefined;
    const buf = await readOrUndefined(() => readFile(this.file(rel, '.bin')));
    // เทียบ hash กับ base: ถ้า .bin ไม่ตรงกับ .json (เช่น ล่มระหว่างเขียนสองไฟล์) ถือว่าไม่มี base กัน 3-way merge เพี้ยน
    return buf && sha1(buf) === base.hash ? buf : undefined;
  }

  async set(rel: string, stat: FileStat, content: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // เขียนเนื้อหาก่อน json แบบ atomic: ถ้าล่มระหว่างสองบรรทัดนี้ json จะยังเก่าและ content() จะจับ hash ไม่ตรงได้
    await writeAtomic(this.file(rel, '.bin'), content);
    const base: Base = { mtime: stat.mtime, size: stat.size, hash: sha1(content) };
    await writeAtomic(this.file(rel, '.json'), JSON.stringify(base));
  }

  async delete(rel: string): Promise<void> {
    await rm(this.file(rel, '.json'), { force: true });
    await rm(this.file(rel, '.bin'), { force: true });
  }
}
