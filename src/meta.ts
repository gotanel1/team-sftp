import { posix } from 'node:path';
import type { Meta } from './conflict';
import type { RemoteFs } from './remote';

export const META_DIR = '.sftp-meta';
export const metaRel = (rel: string) => posix.join(META_DIR, `${rel}.json`);

// meta มาจากเซิร์ฟเวอร์ เชื่อไม่ได้: รูปร่างผิดถือว่าไม่มี
const isMeta = (m: any): m is Meta =>
  typeof m?.hash === 'string' && typeof m.user === 'string' && Number.isFinite(m.time);

export async function readMeta(remote: RemoteFs, rel: string): Promise<Meta | undefined> {
  try {
    const m = JSON.parse((await remote.get(metaRel(rel))).toString('utf8'));
    return isMeta(m) ? m : undefined;
  } catch (e: any) {
    if (e instanceof SyntaxError) return undefined; // meta เสีย ถือว่าไม่มี
    if (e?.code === 2 || e?.code === 'ENOENT' || e?.code === 550) return undefined; // ยังไม่มี meta (2 = SFTP NO_SUCH_FILE, 550 = FTP)
    throw e;
  }
}

export const writeMeta = (remote: RemoteFs, rel: string, meta: Meta) =>
  remote.writeFile(metaRel(rel), Buffer.from(JSON.stringify(meta)));
