import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { RemoteSearchView, pathFromQuery } from '../../src/searchView';
import { RemoteTree } from '../../src/remoteExplorer';
import type { Config } from '../../src/config';
import type { App } from '../../src/ui';

const FILES: Record<string, string[]> = { '': ['products/', 'blog/', 'product-list.php', 'index.php'], products: ['wood/', 'index.php'] };

/** เซิร์ฟเวอร์จำลอง + RemoteTree จริง: ทุกครั้งที่ tree เปลี่ยน อ่านแถวใหม่เหมือนที่ VS Code ทำ */
function makeHarness() {
  const list = vi.fn(async (dir: string) => {
    if (!FILES[dir]) throw new Error('No such file');
    return FILES[dir].map(n => ({ rel: (dir ? `${dir}/` : '') + n.replace('/', ''), isDir: n.endsWith('/'), stat: { mtime: 1, size: 1 } }));
  });
  const app = { ctx: { remote: { list } }, ignored: () => false } as unknown as App;
  const tree = new RemoteTree(async fn => fn(app).catch(() => undefined));
  let rows: string[] = [];
  const read = async () => { rows = (await tree.getChildren()).map(e => (e.up ? '..' : e.rel)); };
  tree.onDidChangeTreeData(() => { void read(); });

  const cfg = { remotePath: '/var/www' } as Config;
  const view = new RemoteSearchView({
    tree,
    getCachedConfig: async () => ({ cfg, ignored: rel => rel === 'node_modules' }),
    relOf: u => (u.path.startsWith('/root/') ? u.path.slice(6) : undefined),
    uriOf: rel => vscode.Uri.from({ scheme: 'file', path: `/root/${rel}` }),
    ignoredMessage: rel => `${rel} ignored`,
  });
  const receive = new vscode.EventEmitter<unknown>();
  const posted: any[] = [];
  const webview = {
    options: {},
    html: '',
    postMessage: async (msg: unknown) => { posted.push(msg); return true; },
    onDidReceiveMessage: receive.event,
  };
  view.resolveWebviewView({ webview, onDidDispose: new vscode.EventEmitter<void>().event } as any);
  const exec = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
  return {
    view, tree, list, webview, posted, exec, read,
    rows: () => rows,
    send: (msg: unknown) => receive.fire(msg),
    state: () => posted.filter(m => m.type === 'state').at(-1)?.state,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RemoteSearchView', () => {
  it('renders a strict CSP with a nonce', () => {
    const h = makeHarness();
    expect(h.webview.options).toEqual({ enableScripts: true });
    expect(h.webview.html).toMatch(/Content-Security-Policy.*default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-[A-Za-z0-9+/=]+'/);
    h.view.dispose();
  });

  it('searches files and folders of the open folder only, and typing never asks the server', async () => {
    const h = makeHarness();
    await h.read();
    h.send({ type: 'ready' });
    expect(h.state()).toMatchObject({ dir: '', status: 'ready', total: 4 });

    h.send({ type: 'query', value: 'PROD' });
    await vi.waitFor(() => expect(h.rows()).toEqual(['products', 'product-list.php']));
    expect(h.state()).toMatchObject({ found: 2, total: 4 });
    h.send({ type: 'query', value: 'list prod' });
    await vi.waitFor(() => expect(h.rows()).toEqual(['product-list.php']));
    h.send({ type: 'query', value: 'wood' }); // อยู่ใน products: ไม่เจอจาก root
    await vi.waitFor(() => expect(h.rows()).toEqual([]));
    h.send({ type: 'query', value: '' });
    await vi.waitFor(() => expect(h.rows()).toHaveLength(4));
    expect(h.list.mock.calls).toEqual([['', { needStat: false }]]);
    h.view.dispose();
  });

  it('entering a folder starts a new search there with one listing; reload lists again; × goes to the top', async () => {
    const h = makeHarness();
    await h.read();
    h.send({ type: 'query', value: 'prod' });
    const { visit } = h.state();
    h.list.mockClear();
    h.tree.open('products');
    await vi.waitFor(() => expect(h.rows()).toEqual(['..', 'products/wood', 'products/index.php']));
    expect(h.state()).toMatchObject({ dir: 'products', query: '', visit: visit + 1 });

    h.send({ type: 'query', value: 'products' }); // ชื่อโฟลเดอร์ที่เปิดอยู่ต้องไม่ตรงกับทุกอย่างข้างใน
    await vi.waitFor(() => expect(h.rows()).toEqual(['..']));
    expect(h.list).toHaveBeenCalledTimes(1);
    h.send({ type: 'reload' });
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
    expect(h.state()).toMatchObject({ dir: 'products', query: 'products' });
    h.send({ type: 'root' });
    await vi.waitFor(() => expect(h.rows()).toHaveLength(4));
    h.view.dispose();
  });

  it('a folder that cannot be read is not asked for again on every key press', async () => {
    const h = makeHarness();
    h.tree.open('gone');
    await vi.waitFor(() => expect(h.state()?.status).toBe('error'));
    for (const value of ['a', 'ab', 'abc']) h.send({ type: 'query', value });
    await vi.waitFor(() => expect(h.rows()).toEqual(['..']));
    await h.read();
    expect(h.list).toHaveBeenCalledTimes(1);
    h.view.dispose();
  });

  it('Enter opens the only match, or the pasted path wherever it is, and refuses paths outside the project', async () => {
    const h = makeHarness();
    await h.read();
    const enter = async (value: string) => {
      h.exec.mockClear();
      h.send({ type: 'enter', value });
      await new Promise(r => setTimeout(r));
      return h.exec.mock.calls;
    };
    expect(await enter('index')).toEqual([['teamSftp.openRemote', 'index.php']]);
    expect(await enter('blog')).toEqual([['teamSftp.openFolder', 'blog']]);
    expect(await enter('prod')).toEqual([]); // เจอสองรายการ
    expect(await enter('')).toEqual([]);
    expect(await enter('https://shop.example.com/products/wood/index.php?x=1')).toEqual([['teamSftp.openRemote', 'products/wood/index.php']]);
    expect(await enter('/var/www/products/wood/')).toEqual([['teamSftp.openFolder', 'products/wood']]);
    const warn = vi.spyOn(vscode.window, 'showWarningMessage');
    expect(await enter('../../etc/passwd')).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ไม่ใช่ path ในโปรเจกต์'));
    expect(h.list).toHaveBeenCalledTimes(1);
    h.view.dispose();
  });

  it('openSearch refuses ignored folders and focuses the box, also when it was not on screen yet', async () => {
    const h = makeHarness();
    const err = vi.spyOn(vscode.window, 'showErrorMessage');
    await h.view.openSearch('node_modules');
    expect(err).toHaveBeenCalledWith('Team SFTP: node_modules ignored');
    expect(h.tree.dir).toBe('');
    await h.view.openSearch('products');
    expect(h.tree.dir).toBe('products');
    expect(h.exec).toHaveBeenCalledWith('teamSftp.searchView.focus');
    expect(h.posted).toContainEqual({ type: 'focus' });
    h.view.dispose();
  });
});

describe('pathFromQuery', () => {
  it('turns server paths, URLs, leading slashes and backslashes into a project path', () => {
    const root = '/var/www';
    expect(pathFromQuery('products/acrylic/index.php', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('/products/acrylic/index.php', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('  ./products/acrylic/index.php ', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('products\\acrylic\\index.php', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('/var/www/products/acrylic/index.php', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('https://shop.com/products/acrylic/index.php?id=2#top', root)).toBe('products/acrylic/index.php');
    expect(pathFromQuery('http://shop.com/products/my%20file.php', root)).toBe('products/my file.php');
    expect(pathFromQuery('products/', root)).toBe('products/');
    expect(pathFromQuery('/var/www-old/a.php', root)).toBe('var/www-old/a.php'); // ไม่ใช่ root ของโปรเจกต์: ตัดแค่ / นำหน้า
  });

  it('ignores plain names, phrases and paths that climb out of the project', () => {
    expect(pathFromQuery('index.php', '/var/www')).toBeUndefined();
    expect(pathFromQuery('acrylic index', '/var/www')).toBeUndefined();
    expect(pathFromQuery('products/../../etc/passwd', '/var/www')).toBeUndefined();
    expect(pathFromQuery('products//index.php', '/var/www')).toBeUndefined();
    expect(pathFromQuery('/', '/var/www')).toBeUndefined();
    // พบจาก monkey test: %5C (\) ใน URL ต้องเป็นตัวแบ่ง path ไม่งั้น ..\ หลุดการเช็ก
    expect(pathFromQuery('https://s.com/a%5C..%5C..%5Cetc/passwd', '/var/www')).toBeUndefined();
    expect(pathFromQuery('https://s.com/a%5Cb.php', '/var/www')).toBe('a/b.php');
  });
});
