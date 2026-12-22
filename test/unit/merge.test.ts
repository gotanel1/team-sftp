import { describe, it, expect } from 'vitest';
import { merge2, merge3, hasMarkers, isBinary, mergeBytes } from '../../src/merge';

describe('merge3', () => {
  it('แก้คนละบรรทัด → merge ได้เลย', () => {
    expect(merge3('a\nb\nc', 'A\nb\nc', 'a\nb\nC', 'สมชาย')).toEqual({ text: 'A\nb\nC', conflict: false });
  });
  it('แก้บรรทัดเดียวกัน → ใส่ marker พร้อมชื่อ', () => {
    const r = merge3('a\nb', 'X\nb', 'Y\nb', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('<<<<<<< ของคุณ\nX\n=======\nY\n>>>>>>> สมชาย\nb');
  });
  it('แก้เหมือนกันทั้งสองฝั่ง → ไม่ใช่ conflict', () => {
    expect(merge3('a', 'b', 'b', 'x')).toEqual({ text: 'b', conflict: false });
  });
  it('รักษา CRLF ของไฟล์เรา', () => {
    expect(merge3('a\r\nb\r\nc', 'A\r\nb\r\nc', 'a\r\nb\r\nC', 'x').text).toBe('A\r\nb\r\nC');
  });
  it('base ว่างจริง ("") ยังใช้ 3-way merge ปกติ', () => {
    expect(merge3('', '', 'hello', 'สมชาย')).toEqual({ text: 'hello', conflict: false });
  });
});

describe('merge2 / noBase (base === undefined)', () => {
  it('ต่างกันแค่บรรทัดเดียว → บรรทัดอื่นสะอาด ใส่ marker เฉพาะบรรทัดที่ต่าง', () => {
    const r = merge3(undefined, 'a\nb\nc\nd\ne', 'a\nb\nC\nd\ne', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('a\nb\n<<<<<<< ของคุณ\nc\n=======\nC\n>>>>>>> สมชาย\nd\ne');
  });
  it('ต่างกันหลายจุด → ใส่ marker แยกแต่ละจุด บรรทัดคั่นกลางยังสะอาด', () => {
    const r = merge2('a\nb\nc\nd', 'a\nB\nc\nD', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('a\n<<<<<<< ของคุณ\nb\n=======\nB\n>>>>>>> สมชาย\nc\n<<<<<<< ของคุณ\nd\n=======\nD\n>>>>>>> สมชาย');
  });
  it('เหมือนกันทุกบรรทัด → ไม่มี conflict', () => {
    expect(merge3(undefined, 'a\nb\nc', 'a\nb\nc', 'สมชาย')).toEqual({ text: 'a\nb\nc', conflict: false });
  });
  it('ฝั่งหนึ่งมีบรรทัดเพิ่ม → ใส่ marker เฉพาะบรรทัดที่เพิ่ม', () => {
    const r = merge3(undefined, 'a\nb\nc', 'a\nc', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('a\n<<<<<<< ของคุณ\nb\n=======\n>>>>>>> สมชาย\nc');
  });
  it('ฝั่งหนึ่งว่าง → ไม่มีบรรทัดว่างเกินใน marker', () => {
    const r = merge3(undefined, '', 'hello', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('<<<<<<< ของคุณ\n=======\nhello\n>>>>>>> สมชาย');
  });
  it('รักษา CRLF ของไฟล์เราใน 2-way merge', () => {
    const r = merge3(undefined, 'a\r\nb\r\nc', 'a\r\nB\r\nc', 'สมชาย');
    expect(r.conflict).toBe(true);
    expect(r.text).toBe('a\r\n<<<<<<< ของคุณ\r\nb\r\n=======\r\nB\r\n>>>>>>> สมชาย\r\nc');
  });
});

describe('mergeBytes', () => {
  // TIS-620: ตัวอักษรไทย U+0Exx = byte 0xA0 + (xx) ซึ่งไม่ใช่ UTF-8 ที่ถูกต้อง
  const tis = (s: string) => Buffer.from([...s].map(ch => { const n = ch.charCodeAt(0); return n >= 0xe00 ? n - 0xe00 + 0xa0 : n; }));

  it('ไฟล์ TIS-620 → ได้ byte เดิมครบ ทั้งตอน merge ผ่านและตอนชนกัน', () => {
    const base = tis('หัวข้อ\n1\n2\n3\n');
    const clean = mergeBytes(base, tis('หัวข้อ\n1 ของเรา\n2\n3\n'), tis('หัวข้อ\n1\n2\n3 ของเขา\n'), 'สมชาย')!;
    expect(clean.conflict).toBe(false);
    expect(clean.data.equals(tis('หัวข้อ\n1 ของเรา\n2\n3 ของเขา\n'))).toBe(true);
    const clash = mergeBytes(base, tis('หัวข้อ\nเรา\n2\n3\n'), tis('หัวข้อ\nเขา\n2\n3\n'), 'สมชาย')!;
    expect(clash.conflict).toBe(true);
    expect(clash.data.includes(tis('หัวข้อ\n')) && clash.data.includes(tis('เรา\n')) && clash.data.includes(tis('เขา\n'))).toBe(true);
  });

  it('ไฟล์ UTF-8 → ผลและชื่อใน marker ยังเป็นภาษาไทยปกติ', () => {
    const m = mergeBytes(Buffer.from('ก\n'), Buffer.from('ข\n'), Buffer.from('ค\n'), 'สมชาย')!;
    expect(m.data.toString()).toBe('<<<<<<< ของคุณ\nข\n=======\nค\n>>>>>>> สมชาย\n');
  });

  it('สองฝั่งคนละ encoding → ไม่ merge (ไฟล์เดียวจะมีสอง encoding) แต่ฝั่งที่เป็น ASCII ล้วนเข้าได้กับทุกแบบ', () => {
    expect(mergeBytes(undefined, Buffer.from('สวัสดี\n'), tis('สวัสดี\n'), 'x')).toBeUndefined();
    expect(mergeBytes(Buffer.from('a\n'), Buffer.from('a\n'), tis('สวัสดี\n'), 'x')?.data.equals(tis('สวัสดี\n'))).toBe(true);
  });
});

describe('hasMarkers / isBinary', () => {
  it('เจอ marker ต้นบรรทัด', () => expect(hasMarkers('x\n<<<<<<< ของคุณ\ny')).toBe(true));
  it('ไม่มี marker', () => expect(hasMarkers('a <<<<<<< b')).toBe(false));
  it('binary มี byte 0', () => expect(isBinary(Buffer.from([1, 0, 2]))).toBe(true));
  it('ข้อความ', () => expect(isBinary(Buffer.from('สวัสดี'))).toBe(false));
});
