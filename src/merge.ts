import { diff3Merge, diffComm } from 'node-diff3';

const lines = (s: string) => (s === '' ? [] : s.split(/\r?\n/));

function pushAll(target: string[], items: readonly string[]) {
  for (const item of items) target.push(item);
}

export function merge2(ours: string, theirs: string, theirLabel: string): { text: string; conflict: boolean } {
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let conflict = false;
  for (const block of diffComm(lines(ours), lines(theirs))) {
    if (block.common) {
      pushAll(out, block.common);
    } else {
      conflict = true;
      out.push('<<<<<<< ของคุณ');
      pushAll(out, block.buffer1);
      out.push('=======');
      pushAll(out, block.buffer2);
      out.push(`>>>>>>> ${theirLabel}`);
    }
  }
  return { text: out.join(eol), conflict };
}

export function merge3(base: string | undefined, ours: string, theirs: string, theirLabel: string): { text: string; conflict: boolean } {
  if (base === undefined) return merge2(ours, theirs, theirLabel);
  const eol = ours.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let conflict = false;
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (block.ok) {
      pushAll(out, block.ok);
    } else if (block.conflict) {
      conflict = true;
      out.push('<<<<<<< ของคุณ');
      pushAll(out, block.conflict.a);
      out.push('=======');
      pushAll(out, block.conflict.b);
      out.push(`>>>>>>> ${theirLabel}`);
    }
  }
  return { text: out.join(eol), conflict };
}

export const hasMarkers = (text: string) => /^(<<<<<<<|>>>>>>>) /m.test(text);

// shortcut: ดูแค่ byte 0 ใน 8KB แรก พอสำหรับไฟล์ทั่วไป ถ้าเจอ UTF-16 ค่อยเปลี่ยนวิธี
export const isBinary = (data: Uint8Array) => data.subarray(0, 8000).includes(0);
