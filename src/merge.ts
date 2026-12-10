import { diff3Merge } from 'node-diff3';

export function merge3(base: string, ours: string, theirs: string, theirLabel: string): { text: string; conflict: boolean } {
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const lines = (s: string) => s.split(/\r?\n/);
  const out: string[] = [];
  let conflict = false;
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (block.ok) out.push(...block.ok);
    else if (block.conflict) {
      conflict = true;
      out.push('<<<<<<< ของคุณ', ...block.conflict.a, '=======', ...block.conflict.b, `>>>>>>> ${theirLabel}`);
    }
  }
  return { text: out.join(eol), conflict };
}

export const hasMarkers = (text: string) => /^(<<<<<<<|>>>>>>>) /m.test(text);

// shortcut: ดูแค่ byte 0 ใน 8KB แรก พอสำหรับไฟล์ทั่วไป ถ้าเจอ UTF-16 ค่อยเปลี่ยนวิธี
export const isBinary = (data: Uint8Array) => data.subarray(0, 8000).includes(0);
