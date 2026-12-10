import { describe, it, expect } from 'vitest';
import { merge3, hasMarkers, isBinary } from '../../src/merge';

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
});

describe('hasMarkers / isBinary', () => {
  it('เจอ marker ต้นบรรทัด', () => expect(hasMarkers('x\n<<<<<<< ของคุณ\ny')).toBe(true));
  it('ไม่มี marker', () => expect(hasMarkers('a <<<<<<< b')).toBe(false));
  it('binary มี byte 0', () => expect(isBinary(Buffer.from([1, 0, 2]))).toBe(true));
  it('ข้อความ', () => expect(isBinary(Buffer.from('สวัสดี'))).toBe(false));
});
