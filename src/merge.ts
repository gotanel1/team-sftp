import { isAscii, isUtf8 } from 'node:buffer';
import { diff3Merge, diffComm } from 'node-diff3';

const lines = (s: string) => (s === '' ? [] : s.split(/\r?\n/));

function pushAll(target: string[], items: readonly string[]) {
  for (const item of items) target.push(item);
}

const OUR_LABEL = 'ของคุณ';

export function merge2(ours: string, theirs: string, theirLabel: string, ourLabel = OUR_LABEL): { text: string; conflict: boolean } {
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let conflict = false;
  for (const block of diffComm(lines(ours), lines(theirs))) {
    if (block.common) {
      pushAll(out, block.common);
    } else {
      conflict = true;
      out.push(`<<<<<<< ${ourLabel}`);
      pushAll(out, block.buffer1);
      out.push('=======');
      pushAll(out, block.buffer2);
      out.push(`>>>>>>> ${theirLabel}`);
    }
  }
  return { text: out.join(eol), conflict };
}

export function merge3(base: string | undefined, ours: string, theirs: string, theirLabel: string, ourLabel = OUR_LABEL): { text: string; conflict: boolean } {
  if (base === undefined) return merge2(ours, theirs, theirLabel, ourLabel);
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let conflict = false;
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (block.ok) {
      pushAll(out, block.ok);
    } else if (block.conflict) {
      conflict = true;
      out.push(`<<<<<<< ${ourLabel}`);
      pushAll(out, block.conflict.a);
      out.push('=======');
      pushAll(out, block.conflict.b);
      out.push(`>>>>>>> ${theirLabel}`);
    }
  }
  return { text: out.join(eol), conflict };
}

/**
 * merge ระดับ byte: อ่านเป็น latin1 (1 byte = 1 ตัวอักษร) ไฟล์ที่ไม่ใช่ UTF-8 เช่น TIS-620 จึงได้ byte เดิมกลับมาครบ
 * คืน undefined เมื่อสองฝั่งใช้ encoding คนละแบบ: รวมกันแล้วไฟล์เดียวจะมีสอง encoding
 */
export function mergeBytes(base: Buffer | undefined, ours: Buffer, theirs: Buffer, theirLabel: string): { data: Buffer; conflict: boolean } | undefined {
  if (!isAscii(ours) && !isAscii(theirs) && isUtf8(ours) !== isUtf8(theirs)) return undefined;
  const bytes = (v: Buffer | string) => Buffer.from(v as string).toString('latin1');
  const m = merge3(base && bytes(base), bytes(ours), bytes(theirs), bytes(theirLabel), bytes(OUR_LABEL));
  return { data: Buffer.from(m.text, 'latin1'), conflict: m.conflict };
}

export const hasMarkers = (text: string) => /^(<<<<<<<|>>>>>>>) /m.test(text);

// shortcut: ดูแค่ byte 0 ใน 8KB แรก พอสำหรับไฟล์ทั่วไป ถ้าเจอ UTF-16 ค่อยเปลี่ยนวิธี
export const isBinary = (data: Uint8Array) => data.subarray(0, 8000).includes(0);
