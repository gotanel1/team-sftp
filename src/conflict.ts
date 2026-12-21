import { createHash } from 'node:crypto';

export interface FileStat { mtime: number; size: number }
export interface Base extends FileStat { hash: string }
export interface Meta { hash: string; user: string; time: number }

export type Conflict = { kind: 'conflict'; reason: 'changed' | 'deleted' | 'noBase'; user?: string; time?: number };
export type Decision = { kind: 'upload' } | { kind: 'needHash' } | Conflict;

export interface DecideInput { base?: Base; remote?: FileStat; meta?: Meta; remoteHash?: string; localHash: string }

export const sha1 = (data: Uint8Array) => createHash('sha1').update(data).digest('hex');

/** ไฟล์บนเซิร์ฟเวอร์อาจถูกแก้ไปแล้ว (ดูจาก stat และ meta ยังไม่ได้ดู hash) */
export function isRemoteChanged(base: Base, remote: FileStat, meta?: Meta): boolean {
  return remote.mtime !== base.mtime || remote.size !== base.size || (meta !== undefined && meta.hash !== base.hash);
}

export function decide({ base, remote, meta, remoteHash, localHash }: DecideInput): Decision {
  if (!remote) return base ? { kind: 'conflict', reason: 'deleted' } : { kind: 'upload' };
  // มีเนื้อหาจริงแล้วตัดสินจาก hash เสมอ: stat ของ SFTP/FTP ละเอียดแค่วินาที แก้ในวินาทีเดียวกันโดยขนาดเท่าเดิม stat จะดูเหมือนเดิม
  if (remoteHash === undefined) return base && !isRemoteChanged(base, remote, meta) ? { kind: 'upload' } : { kind: 'needHash' };
  if (remoteHash === localHash || remoteHash === base?.hash) return { kind: 'upload' };
  // meta บอกชื่อได้เฉพาะเมื่อตรงกับไฟล์จริง ไม่งั้นมีคนแก้นอก extension
  const who = meta && meta.hash === remoteHash ? { user: meta.user, time: meta.time } : {};
  return { kind: 'conflict', reason: base ? 'changed' : 'noBase', ...who };
}

export function ago(time: number, now = Date.now()): string {
  const m = Math.round((now - time) / 60_000);
  if (m < 1) return 'เมื่อสักครู่';
  if (m < 60) return `เมื่อ ${m} นาทีก่อน`;
  if (m < 1440) return `เมื่อ ${Math.round(m / 60)} ชั่วโมงก่อน`;
  return `เมื่อ ${Math.round(m / 1440)} วันก่อน`;
}

export function describeConflict(rel: string, c: Conflict, now = Date.now()): string {
  const who = c.user ? `${c.user} ${ago(c.time ?? now, now)}` : 'ไม่ทราบผู้แก้';
  if (c.reason === 'deleted') return `${rel} ถูกลบออกจากเซิร์ฟเวอร์แล้ว`;
  if (c.reason === 'noBase') return `${rel} บนเซิร์ฟเวอร์ต่างจากไฟล์ของคุณ และยังไม่เคย sync (แก้ล่าสุดโดย ${who})`;
  return `${rel} ถูกแก้บนเซิร์ฟเวอร์โดย ${who}`;
}
