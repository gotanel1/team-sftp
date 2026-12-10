import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, makeIgnore, pool, walkLocal } from '../../src/sync';

const base = { mtime: 1, size: 1, hash: 'B' };
const same = { mtime: 1, size: 1 };
const moved = { mtime: 2, size: 1 };

describe('classify', () => {
  it('มีแค่ในเครื่อง → upload', () => expect(classify({ rel: 'a', local: { hash: 'L' } })).toBe('upload'));
  it('มีแค่บนเซิร์ฟเวอร์ → download', () => expect(classify({ rel: 'a', remote: same })).toBe('download'));
  it('มีทั้งสองฝั่งแต่ไม่มี base → conflict', () => expect(classify({ rel: 'a', local: { hash: 'L' }, remote: same })).toBe('conflict'));
  it('ไม่มีใครแก้ → skip', () => expect(classify({ rel: 'a', base, local: { hash: 'B' }, remote: same })).toBe('skip'));
  it('แก้ในเครื่อง → upload', () => expect(classify({ rel: 'a', base, local: { hash: 'L' }, remote: same })).toBe('upload'));
  it('แก้บนเซิร์ฟเวอร์ → download', () => expect(classify({ rel: 'a', base, local: { hash: 'B' }, remote: moved })).toBe('download'));
  it('แก้ทั้งสองฝั่ง → conflict', () => expect(classify({ rel: 'a', base, local: { hash: 'L' }, remote: moved })).toBe('conflict'));
  it('ถูกลบฝั่งเดียว → deleted', () => {
    expect(classify({ rel: 'a', base, remote: same })).toBe('deleted');
    expect(classify({ rel: 'a', base, local: { hash: 'B' } })).toBe('deleted');
  });
});

describe('makeIgnore', () => {
  const ig = makeIgnore(['node_modules', '*.log', 'dist/']);
  it('ชื่อโฟลเดอร์ตรงที่ไหนก็ได้', () => {
    expect(ig('node_modules')).toBe(true);
    expect(ig('src/node_modules')).toBe(true);
  });
  it('glob', () => expect(ig('x/y.log')).toBe(true));
  it('ไฟล์ปกติ', () => expect(ig('src/a.ts')).toBe(false));
  it('.sftp-meta ถูกข้ามเสมอ', () => expect(makeIgnore([])('.sftp-meta')).toBe(true));
  it('ไฟล์ .sftp-tmp ที่ค้างจากการอัปโหลดถูกข้ามเสมอ', () => expect(makeIgnore([])('src/a.ts.1a2b3c4d.sftp-tmp')).toBe(true));
  it('ไฟล์ข้างในโฟลเดอร์ที่ ignore ถูกข้ามด้วย', () => {
    const cfg = makeIgnore(['.vscode', '.git', 'node_modules', 'dist/']);
    for (const rel of ['.vscode/settings.json', '.vscode/sftp.json', '.git/COMMIT_EDITMSG', 'node_modules/x/index.js', 'dist/a.js', '.sftp-meta/a.php.json', 'src/node_modules/y.js'])
      expect(cfg(rel), rel).toBe(true);
    expect(cfg('src/dist.ts')).toBe(false);
    expect(cfg('src/a.php')).toBe(false);
  });
});

describe('pool / walkLocal', () => {
  it('pool ทำงานครบและไม่เกิน n พร้อมกัน', async () => {
    let running = 0, max = 0;
    const done: number[] = [];
    await pool([1, 2, 3, 4, 5, 6], 2, async n => {
      max = Math.max(max, ++running);
      await new Promise(r => setTimeout(r, 5));
      done.push(n);
      running--;
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(max).toBe(2);
  });
  it('walkLocal ข้ามโฟลเดอร์ที่ ignore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wl-'));
    await mkdir(join(root, 'src'));
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'src', 'a.ts'), 'a');
    await writeFile(join(root, 'node_modules', 'b.js'), 'b');
    expect(await walkLocal(root, makeIgnore(['node_modules']))).toEqual(['src/a.ts']);
  });
});
