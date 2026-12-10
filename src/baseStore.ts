import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

export class BaseStore {
  constructor(private dir: string) {}

  private file(rel: string, ext: string) {
    return join(this.dir, sha1(Buffer.from(rel)) + ext);
  }

  get(rel: string): Promise<Base | undefined> {
    return readOrUndefined(async () => JSON.parse(await readFile(this.file(rel, '.json'), 'utf8')));
  }

  content(rel: string): Promise<Buffer | undefined> {
    return readOrUndefined(() => readFile(this.file(rel, '.bin')));
  }

  async set(rel: string, stat: FileStat, content: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // เขียนเนื้อหาก่อน json: ถ้ามี json แปลว่ามีเนื้อหาครบแล้ว
    await writeFile(this.file(rel, '.bin'), content);
    const base: Base = { mtime: stat.mtime, size: stat.size, hash: sha1(content) };
    await writeFile(this.file(rel, '.json'), JSON.stringify(base));
  }

  async delete(rel: string): Promise<void> {
    await rm(this.file(rel, '.json'), { force: true });
    await rm(this.file(rel, '.bin'), { force: true });
  }
}
