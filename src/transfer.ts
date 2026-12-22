import { Conflict, FileStat, decide, sha1 } from './conflict';
import { readMeta, writeMeta } from './meta';
import type { RemoteFs } from './remote';
import type { BaseStore } from './baseStore';

export interface Ctx { remote: RemoteFs; bases: BaseStore; user: string; now?: () => number }

export class RaceError extends Error {}

export type ConflictResult = { kind: 'conflict'; decision: Conflict; remoteStat?: FileStat; remoteContent?: Buffer };
export type UploadResult = { kind: 'uploaded'; metaFailed?: boolean } | ConflictResult;

const MAX_ATTEMPTS = 3;
/** ไฟล์ไม่เกินขนาดนี้ เทียบเนื้อหาจริงก่อน rename (ดาวน์โหลดเพิ่ม 1 ครั้ง): stat อย่างเดียวพลาดการแก้ในวินาทีเดียวกันที่ขนาดไม่เปลี่ยน */
export const VERIFY_MAX_BYTES = 1024 * 1024;
const isMissing = (e: any) => e?.code === 2 || e?.code === 'ENOENT' || e?.code === 550; // ตามสัญญา RemoteFs.get
const busy = (rel: string) => new Error(`${rel} ถูกเปลี่ยนบนเซิร์ฟเวอร์ตลอดเวลา ลองใหม่ภายหลัง`);

export async function tryUpload(ctx: Ctx, rel: string, local: Buffer): Promise<UploadResult> {
  let raced = false;
  const localHash = sha1(local);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const base = await ctx.bases.get(rel);
    let remoteStat = await ctx.remote.stat(rel);
    const meta = await readMeta(ctx.remote, rel);
    let d = decide({ base, remote: remoteStat, meta, localHash });
    let remoteContent: Buffer | undefined;
    // ชน RaceError รอบก่อน: stat อาจเหมือนเดิมทั้งที่เนื้อหาเปลี่ยนแล้ว ต้องดูเนื้อหาจริง ไม่งั้นชนซ้ำจนครบรอบแทนที่จะเจอ conflict
    if (d.kind === 'needHash' || (raced && remoteStat && remoteStat.size <= VERIFY_MAX_BYTES)) {
      ({ stat: remoteStat, data: remoteContent } = await readComplete(ctx, rel, remoteStat!));
      d = decide({ base, remote: remoteStat, meta, localHash, remoteHash: sha1(remoteContent) });
    }
    if (d.kind === 'conflict') return { kind: 'conflict', decision: d, remoteStat, remoteContent };
    if (d.kind === 'needHash') throw new Error('unreachable: needHash after hashing');
    // เนื้อหาที่เราตัดสินใจทับ: ตอน rename บนเซิร์ฟเวอร์ต้องยังเป็นอันนี้
    const expectedHash = remoteContent ? sha1(remoteContent) : remoteStat ? base?.hash : undefined;
    // ของบนเซิร์ฟเวอร์เหมือนของเราทุก byte: ไม่อัปโหลดซ้ำ และไม่เขียนชื่อเราทับคนอัปโหลดจริงใน meta
    if (remoteStat && expectedHash === localHash) {
      if (remoteContent) await ctx.bases.set(rel, remoteStat, remoteContent);
      // raced แล้วเจอเนื้อหาของเราเอง = รอบก่อน rename สำเร็จแต่คำตอบหาย จึงยังไม่ได้เขียน meta
      return raced && meta?.hash !== localHash ? sign(ctx, rel, localHash) : { kind: 'uploaded' };
    }
    try {
      return await commit(ctx, rel, local, remoteStat, expectedHash);
    } catch (e) {
      if (!(e instanceof RaceError)) throw e; // RaceError: ตรวจใหม่ทั้งหมด
      raced = true;
    }
  }
  throw busy(rel);
}

/**
 * อัปโหลดจริง: ถ้าไฟล์บนเซิร์ฟเวอร์ไม่ตรงกับ expected ตอนจะ rename จะโยน RaceError
 * expectedHash: ไฟล์เล็กเทียบเนื้อหาจริงด้วย เพราะ stat เหมือนเดิมได้ทั้งที่เนื้อหาเปลี่ยน
 */
export async function commit(ctx: Ctx, rel: string, local: Buffer, expected: FileStat | undefined, expectedHash?: string): Promise<UploadResult> {
  const raced = () => new RaceError(`${rel} ถูกเปลี่ยนบนเซิร์ฟเวอร์ระหว่างอัปโหลด ยังไม่ได้เขียนทับ ลองใหม่อีกครั้ง`);
  const stat = await ctx.remote.putAtomic(rel, local, async () => {
    const now = await ctx.remote.stat(rel);
    if (now?.mtime !== expected?.mtime || now?.size !== expected?.size) throw raced();
    if (expectedHash && now && now.size <= VERIFY_MAX_BYTES) {
      const current = await ctx.remote.get(rel).catch(e => { throw isMissing(e) ? raced() : e; });
      if (sha1(current) !== expectedHash) throw raced();
    }
  });
  // stat หลัง rename: มีคนเขียนแทรกได้ในช่วงสั้นๆ นี้ เช่นเดียวกับช่วง stat→rename ที่ยอมรับอยู่แล้ว
  await ctx.bases.set(rel, stat, local);
  return sign(ctx, rel, sha1(local));
}

/** บันทึกว่าเราเป็นคนอัปโหลดเนื้อหานี้ */
async function sign(ctx: Ctx, rel: string, hash: string): Promise<UploadResult> {
  try {
    await writeMeta(ctx.remote, rel, { hash, user: ctx.user, time: (ctx.now ?? Date.now)() });
    return { kind: 'uploaded' };
  } catch {
    return { kind: 'uploaded', metaFailed: true };
  }
}

/**
 * เขียนทับโดยตั้งใจ: seen = ของบนเซิร์ฟเวอร์ที่ผู้ใช้เห็นและสำรองไว้แล้ว (undefined = ไม่มีไฟล์)
 * เปลี่ยนไปจากนั้น → RaceError คนเรียกต้องให้ผู้ใช้ตัดสินใจจากของใหม่ ห้ามทับซ้ำเอง ไม่งั้นงานที่ไม่มีใครเห็นจะหาย
 */
export function forceUpload(ctx: Ctx, rel: string, local: Buffer, seen: Fetched | undefined): Promise<UploadResult> {
  return commit(ctx, rel, local, seen?.stat, seen && sha1(seen.data));
}

export interface Fetched { stat: FileStat; data: Buffer }

/** อ่านไฟล์จากเซิร์ฟเวอร์ ไม่แตะ base: คนเรียกต้องเขียนไฟล์ในเครื่องให้สำเร็จก่อนแล้วค่อย saveLocal */
export async function fetchRemote(ctx: Ctx, rel: string): Promise<Fetched> {
  const stat = await ctx.remote.stat(rel);
  if (!stat) throw Object.assign(new Error(`ไม่มีไฟล์ ${rel} บนเซิร์ฟเวอร์`), { code: 'ENOENT' });
  return readComplete(ctx, rel, stat);
}

/** อ่านเนื้อหาให้ครบตาม stat กันข้อมูลขาดกลางทาง (เช่น data channel ของ FTP หลุดโดยไม่มี error) ไปทับไฟล์ในเครื่องหรือเข้า merge */
async function readComplete(ctx: Ctx, rel: string, stat: FileStat): Promise<Fetched> {
  const data = await ctx.remote.get(rel);
  if (data.length === stat.size) return { stat, data };
  const again = await ctx.remote.stat(rel); // ขนาดไม่ตรง: ไฟล์เพิ่งเปลี่ยน หรือได้มาไม่ครบ
  if (again?.size === data.length) return { stat: again, data };
  const least = Math.min(stat.size, again?.size ?? stat.size);
  if (data.length < least) throw new Error(`ดาวน์โหลด ${rel} ไม่สมบูรณ์ (เซิร์ฟเวอร์มี ${least} ไบต์ แต่ได้รับ ${data.length} ไบต์) ยังไม่ได้แตะไฟล์ในเครื่อง ลองใหม่อีกครั้ง`);
  return { stat, data }; // ไฟล์โตขึ้นเรื่อยๆ (เช่น log): stat เก่ากว่าเนื้อหา รอบหน้าจะเทียบเนื้อหาจริงเอง
}

/** เขียนไฟล์ในเครื่องก่อน แล้วค่อยให้ base = ของบนเซิร์ฟเวอร์ ถ้าเขียนไม่สำเร็จ base ต้องไม่ขยับ ไม่งั้นงานในเครื่องจะดูเหมือน sync แล้ว */
export async function saveLocal(ctx: Ctx, rel: string, remote: Fetched, write: () => PromiseLike<unknown>): Promise<void> {
  await write();
  await ctx.bases.set(rel, remote.stat, remote.data);
}
