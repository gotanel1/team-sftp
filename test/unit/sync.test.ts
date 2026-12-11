import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseStore } from '../../src/baseStore';
import type { RemoteEntry, RemoteFs } from '../../src/remote';
import { buildPlan, classify, findLocalChanged, makeIgnore, pool, walkLocal, walkRemote } from '../../src/sync';

const dirs: string[] = [];
const tempDir = async (prefix = 'wl-') => {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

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
    for (const rel of ['.vscode/settings.json', '.vscode/team-sftp.json', '.vscode/sftp.json', '.git/COMMIT_EDITMSG', 'node_modules/x/index.js', 'dist/a.js', '.sftp-meta/a.php.json', 'src/node_modules/y.js'])
      expect(cfg(rel), rel).toBe(true);
    expect(cfg('src/dist.ts')).toBe(false);
    expect(cfg('src/a.php')).toBe(false);
  });
  it('pattern ขึ้นต้นด้วย / ผูกกับ root เท่านั้น (ไม่ไปตรงโฟลเดอร์ย่อย)', () => {
    const cfg = makeIgnore(['/vendor', '/build/', '/*.tmp', '/a/b']);
    expect(cfg('vendor')).toBe(true);
    expect(cfg('vendor/x.php')).toBe(true);
    expect(cfg('src/vendor')).toBe(false);
    expect(cfg('src/vendor/x.php')).toBe(false);
    expect(cfg('build/out.js')).toBe(true);
    expect(cfg('sub/build/out.js')).toBe(false);
    expect(cfg('root.tmp')).toBe(true);
    expect(cfg('dir/root.tmp')).toBe(false);
    expect(cfg('a/b/c.txt')).toBe(true);
    expect(cfg('x/a/b/c.txt')).toBe(false);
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
    const root = await tempDir();
    await mkdir(join(root, 'src'));
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'src', 'a.ts'), 'a');
    await writeFile(join(root, 'node_modules', 'b.js'), 'b');
    expect(await walkLocal(root, makeIgnore(['node_modules']))).toEqual(['src/a.ts']);
  });
});

describe('walkRemote / buildPlan', () => {
  const mkRemote = (tree: Record<string, RemoteEntry[] | Error>): RemoteFs => ({
    list: vi.fn(async (dir: string) => {
      const v = tree[dir];
      if (v instanceof Error) throw v;
      return v ?? [];
    }),
  } as unknown as RemoteFs);

  it('walkRemote เรียก onError แล้วข้ามโฟลเดอร์ย่อยที่อ่านไม่ได้โดยไม่หยุดทั้งงาน', async () => {
    const err = new Error('Permission denied');
    const remote = mkRemote({
      '': [
        { rel: 'secret', isDir: true, stat: same },
        { rel: 'ok', isDir: true, stat: same },
        { rel: 'top.txt', isDir: false, stat: same },
      ],
      secret: err,
      ok: [{ rel: 'ok/a.txt', isDir: false, stat: moved }],
    });
    const errors: [string, unknown][] = [];
    const out = await walkRemote(remote, makeIgnore([]), '', new Map(), (d, e) => errors.push([d, e]));
    expect([...out.keys()].sort()).toEqual(['ok/a.txt', 'top.txt']);
    expect(errors).toEqual([['secret', err]]);
  });

  it('walkRemote โยน error ถ้าไม่มี onError หรือถ้าโฟลเดอร์เริ่มต้นอ่านไม่ได้', async () => {
    const err = new Error('Permission denied');
    const subFail = mkRemote({ '': [{ rel: 'secret', isDir: true, stat: same }], secret: err });
    await expect(walkRemote(subFail, makeIgnore([]))).rejects.toThrow('Permission denied');

    const rootFail = mkRemote({ '': err });
    const onError = vi.fn();
    await expect(walkRemote(rootFail, makeIgnore([]), '', new Map(), onError)).rejects.toThrow('Permission denied');
    expect(onError).not.toHaveBeenCalled();
  });

  it('buildPlan ส่งต่อ onError ให้ walkRemote', async () => {
    const root = await tempDir('bp-');
    const bases = new BaseStore(await tempDir('bs-'));
    await writeFile(join(root, 'local.txt'), 'hi');
    const err = new Error('Permission denied');
    const remote = mkRemote({
      '': [
        { rel: 'unreadable', isDir: true, stat: same },
        { rel: 'remote.txt', isDir: false, stat: same },
      ],
      unreadable: err,
    });
    const errors: [string, unknown][] = [];
    const plan = await buildPlan({ remote, bases, user: 'A' }, root, makeIgnore([]), (d, e) => errors.push([d, e]));
    expect(plan.upload).toEqual(['local.txt']);
    expect(plan.download).toEqual(['remote.txt']);
    expect(errors).toEqual([['unreadable', err]]);
  });
});

describe('findLocalChanged', () => {
  it('เดินดูทั้งโฟลเดอร์ (ไม่ส่ง onlyRels): แยก new / modified, ข้ามไฟล์ที่ไม่เปลี่ยนและที่ ignore, เรียงตาม rel', async () => {
    const root = await tempDir('flc-');
    const bases = new BaseStore(await tempDir('flc-bs-'));

    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await writeFile(join(root, 'same.txt'), 'unchanged');
    await writeFile(join(root, 'mod.txt'), 'after');
    await writeFile(join(root, 'src', 'new.ts'), 'brand-new');
    await writeFile(join(root, 'node_modules', 'dep.js'), 'ignored');

    await bases.set('same.txt', { mtime: 1, size: 9 }, Buffer.from('unchanged'));
    await bases.set('mod.txt', { mtime: 1, size: 6 }, Buffer.from('before'));

    const res = await findLocalChanged(root, bases, makeIgnore(['node_modules']));
    expect(res).toEqual([
      { rel: 'mod.txt', kind: 'modified' },
      { rel: 'src/new.ts', kind: 'new' },
    ]);
  });

  it('onlyRels: ตรวจเฉพาะไฟล์ที่ระบุ, ตัดซ้ำ, ข้าม ignored / ไฟล์ที่ถูกลบ (ENOENT) / โฟลเดอร์ (EISDIR)', async () => {
    const root = await tempDir('flc-only-');
    const bases = new BaseStore(await tempDir('flc-only-bs-'));

    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await writeFile(join(root, 'src', 'a.ts'), 'new-a');
    await writeFile(join(root, 'b.ts'), 'v2');
    await writeFile(join(root, 'other.ts'), 'not-in-onlyRels');
    await writeFile(join(root, 'same.ts'), 'same');
    await writeFile(join(root, 'node_modules', 'x.js'), 'ig');

    await bases.set('b.ts', { mtime: 1, size: 2 }, Buffer.from('v1'));
    await bases.set('same.ts', { mtime: 1, size: 4 }, Buffer.from('same'));

    const res = await findLocalChanged(
      root,
      bases,
      makeIgnore(['node_modules']),
      ['src/a.ts', 'src/a.ts', 'b.ts', 'same.ts', 'deleted.ts', 'src', 'node_modules/x.js', ''],
    );
    expect(res).toEqual([
      { rel: 'b.ts', kind: 'modified' },
      { rel: 'src/a.ts', kind: 'new' },
    ]);

    expect(await findLocalChanged(root, bases, makeIgnore([]), [])).toEqual([]);
  });

  it('isCancelled หยุด walkRemote และ findLocalChanged ทันทีไม่ไล่โฟลเดอร์ที่เหลือ', async () => {
    const listed: string[] = [];
    let cancelled = false;
    const remote = {
      list: async (dir: string) => {
        listed.push(dir);
        if (dir === '') {
          return [
            { rel: 'd1', isDir: true, stat: { mtime: 1, size: 0 } },
            { rel: 'd2', isDir: true, stat: { mtime: 1, size: 0 } },
          ];
        }
        cancelled = true;
        return [{ rel: `${dir}/a.php`, isDir: false, stat: { mtime: 1, size: 1 } }];
      },
    } as unknown as RemoteFs;

    const map = await walkRemote(remote, makeIgnore([]), '', new Map(), undefined, () => cancelled);
    expect(listed).toEqual(['', 'd1']);
    expect(map.size).toBe(0);

    const root = await tempDir('flc-cancel-');
    const bases = new BaseStore(await tempDir('flc-cancel-bs-'));
    await writeFile(join(root, 'a.txt'), 'a');
    await writeFile(join(root, 'b.txt'), 'b');
    expect(await findLocalChanged(root, bases, makeIgnore([]), ['a.txt', 'b.txt'], () => true)).toEqual([]);
  });
});
