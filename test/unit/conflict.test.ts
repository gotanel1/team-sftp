import { describe, it, expect } from 'vitest';
import { decide, isRemoteChanged, describeConflict, ago, sha1, Base } from '../../src/conflict';

const base: Base = { mtime: 1000, size: 5, hash: 'B' };
const same = { mtime: 1000, size: 5 };
const moved = { mtime: 2000, size: 6 };

describe('decide', () => {
  it('ไฟล์ใหม่: ไม่มีทั้งบนเซิร์ฟเวอร์และ base → upload', () => {
    expect(decide({ localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('มี base แต่ไฟล์บนเซิร์ฟเวอร์หาย → conflict deleted', () => {
    expect(decide({ base, localHash: 'L' })).toEqual({ kind: 'conflict', reason: 'deleted' });
  });
  it('stat ตรง ไม่มี meta → upload', () => {
    expect(decide({ base, remote: same, localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('stat ตรง meta.hash ตรง base → upload', () => {
    expect(decide({ base, remote: same, meta: { hash: 'B', user: 'a', time: 1 }, localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('stat ตรง แต่ meta.hash ไม่ตรง (แก้ในวินาทีเดียวกัน) → needHash', () => {
    expect(decide({ base, remote: same, meta: { hash: 'X', user: 'a', time: 1 }, localHash: 'L' })).toEqual({ kind: 'needHash' });
  });
  it('stat ไม่ตรง ยังไม่มี hash → needHash', () => {
    expect(decide({ base, remote: moved, localHash: 'L' })).toEqual({ kind: 'needHash' });
  });
  it('stat ไม่ตรง แต่เนื้อหาเท่า base → upload', () => {
    expect(decide({ base, remote: moved, remoteHash: 'B', localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('เนื้อหาบนเซิร์ฟเวอร์เท่ากับของเราอยู่แล้ว → upload', () => {
    expect(decide({ base, remote: moved, remoteHash: 'L', localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('มีคนแก้ และ meta ตรงกับไฟล์ → conflict changed พร้อมชื่อ', () => {
    expect(decide({ base, remote: moved, remoteHash: 'R', meta: { hash: 'R', user: 'สมชาย', time: 5 }, localHash: 'L' }))
      .toEqual({ kind: 'conflict', reason: 'changed', user: 'สมชาย', time: 5 });
  });
  it('มีคนแก้ แต่ meta ไม่ตรงกับไฟล์ → conflict ไม่ทราบผู้แก้', () => {
    expect(decide({ base, remote: moved, remoteHash: 'R', meta: { hash: 'Q', user: 'สมชาย', time: 5 }, localHash: 'L' }))
      .toEqual({ kind: 'conflict', reason: 'changed' });
  });
  it('ไฟล์จริงชนะ meta เก่า: เนื้อหาเท่า base แม้ meta.hash ไม่ตรง → upload', () => {
    expect(decide({ base, remote: moved, remoteHash: 'B', meta: { hash: 'X', user: 'a', time: 1 }, localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('ไม่มี base ยังไม่มี hash → needHash', () => {
    expect(decide({ remote: moved, localHash: 'L' })).toEqual({ kind: 'needHash' });
  });
  it('ไม่มี base แต่เนื้อหาเท่ากัน → upload', () => {
    expect(decide({ remote: moved, remoteHash: 'L', localHash: 'L' })).toEqual({ kind: 'upload' });
  });
  it('ไม่มี base และเนื้อหาต่างกัน → conflict noBase', () => {
    expect(decide({ remote: moved, remoteHash: 'R', localHash: 'L' })).toEqual({ kind: 'conflict', reason: 'noBase' });
  });
});

describe('isRemoteChanged', () => {
  it('stat ตรง ไม่มี meta → false', () => expect(isRemoteChanged(base, same)).toBe(false));
  it('size ต่าง → true', () => expect(isRemoteChanged(base, { mtime: 1000, size: 9 })).toBe(true));
});

describe('describeConflict / ago', () => {
  const now = 10 * 60_000;
  it('บอกชื่อและเวลา', () => {
    expect(describeConflict('a.php', { kind: 'conflict', reason: 'changed', user: 'สมชาย', time: 0 }, now))
      .toBe('a.php ถูกแก้บนเซิร์ฟเวอร์โดย สมชาย เมื่อ 10 นาทีก่อน');
  });
  it('ไม่ทราบผู้แก้', () => {
    expect(describeConflict('a.php', { kind: 'conflict', reason: 'changed' }, now)).toBe('a.php ถูกแก้บนเซิร์ฟเวอร์โดย ไม่ทราบผู้แก้');
  });
  it('ago แบบต่างๆ', () => {
    expect(ago(now - 10_000, now)).toBe('เมื่อสักครู่');
    expect(ago(now - 3 * 3_600_000, now)).toBe('เมื่อ 3 ชั่วโมงก่อน');
  });
  it('sha1', () => expect(sha1(Buffer.from('abc'))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d'));
});
