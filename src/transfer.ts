import { Conflict, FileStat, decide, sha1 } from './conflict';
import { readMeta, writeMeta } from './meta';
import type { RemoteFs } from './remote';
import type { BaseStore } from './baseStore';

export interface Ctx { remote: RemoteFs; bases: BaseStore; user: string; now?: () => number }

export class RaceError extends Error {}

export type ConflictResult = { kind: 'conflict'; decision: Conflict; remoteStat?: FileStat; remoteContent?: Buffer };
export type UploadResult = { kind: 'uploaded'; metaFailed?: boolean } | ConflictResult;

const MAX_ATTEMPTS = 3;
const busy = (rel: string) => new Error(`${rel} ถูกเปลี่ยนบนเซิร์ฟเวอร์ตลอดเวลา ลองใหม่ภายหลัง`);

export async function tryUpload(ctx: Ctx, rel: string, local: Buffer): Promise<UploadResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const base = await ctx.bases.get(rel);
    const remoteStat = await ctx.remote.stat(rel);
    const meta = await readMeta(ctx.remote, rel);
    const localHash = sha1(local);
    let d = decide({ base, remote: remoteStat, meta, localHash });
    let remoteContent: Buffer | undefined;
    if (d.kind === 'needHash') {
      remoteContent = await ctx.remote.get(rel);
      d = decide({ base, remote: remoteStat, meta, localHash, remoteHash: sha1(remoteContent) });
    }
    if (d.kind === 'conflict') return { kind: 'conflict', decision: d, remoteStat, remoteContent };
    if (d.kind === 'needHash') throw new Error('unreachable: needHash after hashing');
    // ไม่มี base แต่ของบนเซิร์ฟเวอร์เหมือนของเราทุก byte: รับเป็น base เลย ไม่อัปโหลดซ้ำและไม่เขียนชื่อเราทับคนอัปโหลดจริงใน meta
    if (!base && remoteStat && remoteContent && sha1(remoteContent) === localHash) {
      await ctx.bases.set(rel, remoteStat, remoteContent);
      return { kind: 'uploaded' };
    }
    try {
      return await commit(ctx, rel, local, remoteStat);
    } catch (e) {
      if (!(e instanceof RaceError)) throw e; // RaceError: ตรวจใหม่ทั้งหมด
    }
  }
  throw busy(rel);
}

/** อัปโหลดจริง: ถ้าไฟล์บนเซิร์ฟเวอร์ไม่ตรงกับ expected ตอนจะ rename จะโยน RaceError */
export async function commit(ctx: Ctx, rel: string, local: Buffer, expected: FileStat | undefined): Promise<UploadResult> {
  const stat = await ctx.remote.putAtomic(rel, local, async () => {
    const now = await ctx.remote.stat(rel);
    if (now?.mtime !== expected?.mtime || now?.size !== expected?.size) throw new RaceError(`${rel} เปลี่ยนระหว่างอัปโหลด`);
  });
  // stat หลัง rename: มีคนเขียนแทรกได้ในช่วงสั้นๆ นี้ เช่นเดียวกับช่วง stat→rename ที่ยอมรับอยู่แล้ว
  await ctx.bases.set(rel, stat, local);
  try {
    await writeMeta(ctx.remote, rel, { hash: sha1(local), user: ctx.user, time: (ctx.now ?? Date.now)() });
    return { kind: 'uploaded' };
  } catch {
    return { kind: 'uploaded', metaFailed: true };
  }
}

export async function forceUpload(ctx: Ctx, rel: string, local: Buffer): Promise<UploadResult> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await commit(ctx, rel, local, await ctx.remote.stat(rel));
    } catch (e) {
      if (!(e instanceof RaceError)) throw e;
    }
  }
  throw busy(rel);
}

export interface Fetched { stat: FileStat; data: Buffer }

/** อ่านไฟล์จากเซิร์ฟเวอร์ ไม่แตะ base: คนเรียกต้องเขียนไฟล์ในเครื่องให้สำเร็จก่อนแล้วค่อย saveLocal */
export async function fetchRemote(ctx: Ctx, rel: string): Promise<Fetched> {
  const stat = await ctx.remote.stat(rel);
  if (!stat) throw new Error(`ไม่มีไฟล์ ${rel} บนเซิร์ฟเวอร์`);
  const data = await ctx.remote.get(rel);
  // กันข้อมูลขาดกลางทาง (เช่น data channel ของ FTP หลุดแล้วคืน 0 ไบต์) ไม่ให้เขียนทับไฟล์ในเครื่องจนว่างเปล่า
  if (stat.size > 0 && data.length === 0) {
    const again = await ctx.remote.stat(rel);
    if (again && again.size === 0) return { stat: again, data };
    throw new Error(`ดาวน์โหลด ${rel} ไม่สมบูรณ์ (เซิร์ฟเวอร์มี ${stat.size} ไบต์ แต่ได้รับ 0 ไบต์) ยกเลิกการเขียนทับไฟล์ในเครื่อง`);
  }
  return { stat, data };
}

/** เขียนไฟล์ในเครื่องก่อน แล้วค่อยให้ base = ของบนเซิร์ฟเวอร์ ถ้าเขียนไม่สำเร็จ base ต้องไม่ขยับ ไม่งั้นงานในเครื่องจะดูเหมือน sync แล้ว */
export async function saveLocal(ctx: Ctx, rel: string, remote: Fetched, write: () => PromiseLike<unknown>): Promise<void> {
  await write();
  await ctx.bases.set(rel, remote.stat, remote.data);
}
