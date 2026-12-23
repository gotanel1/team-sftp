import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { Config } from './config';
import type { RemoteTree } from './remoteExplorer';

interface SearchDeps {
  tree: RemoteTree;
  getCachedConfig: () => Promise<{ cfg: Config; ignored: (rel: string) => boolean } | null>;
  relOf: (uri: vscode.Uri) => string | undefined;
  uriOf: (rel: string) => vscode.Uri;
  ignoredMessage: (rel: string) => string;
}

/**
 * แปลงสิ่งที่วางมาเป็น path ไฟล์ในโปรเจกต์: path บนเซิร์ฟเวอร์ (/var/www/...), URL ของเว็บ, `/products/...`, `products\\...`
 * ไม่ใช่ path (ไม่มี / หรือมีช่องว่าง) หรือชี้ออกนอกโปรเจกต์ → undefined
 */
export function pathFromQuery(query: string, remotePath: string): string | undefined {
  let q = query.trim();
  if (/\s/.test(q)) return undefined; // มีช่องว่าง = ค้นหลายคำ ไม่ใช่ path (%20 ใน URL ยังได้)
  const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(q);
  if (url) {
    q = q.slice(url[0].length).replace(/[?#].*$/, '');
    try { q = decodeURIComponent(q); } catch { /* ใช้ตามที่พิมพ์ */ }
  }
  q = q.replace(/\\/g, '/'); // หลัง decode: %5C ต้องกลายเป็นตัวแบ่ง path ด้วย ไม่งั้น ..\ หลุดการเช็ก ..
  if (!q.includes('/')) return undefined;
  const root = remotePath.replace(/\/+$/, '');
  if (root && (q === root || q.startsWith(`${root}/`))) q = q.slice(root.length);
  q = q.replace(/^(\.?\/)+/, '');
  if (!q || q.split('/').some((seg, i, all) => seg === '..' || seg === '.' || (seg === '' && i < all.length - 1))) return undefined;
  return q;
}

/** ช่องค้นหาเหนือ Remote Explorer: กรองเฉพาะรายการในโฟลเดอร์ที่เปิดอยู่ (สถานะทั้งหมดอยู่ที่ RemoteTree) */
export class RemoteSearchView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'teamSftp.searchView';

  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];
  private pendingFocus = false;
  private treeListener: vscode.Disposable;

  constructor(private readonly deps: SearchDeps) {
    this.treeListener = deps.tree.onDidUpdate(() => this.postState());
  }

  dispose() {
    this.treeListener.dispose();
    this.closeView();
  }

  private closeView() {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
    this.view = undefined;
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.closeView();
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = renderSearchHtml(randomBytes(16).toString('base64'));
    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage(msg => { void this.onMessage(msg); }),
      webviewView.onDidDispose(() => { if (this.view === webviewView) this.closeView(); }),
    );
  }

  private postState() {
    const { dir, query, visit, status, items, matches } = this.deps.tree;
    void this.view?.webview.postMessage({ type: 'state', state: { dir, query, visit, status, found: matches.length, total: items.length } });
  }

  private focusInput() {
    this.pendingFocus = !this.view;
    void this.view?.webview.postMessage({ type: 'focus' });
  }

  /** ไปที่ช่องค้นหา ถ้าระบุ dir = เข้าโฟลเดอร์นั้นก่อน */
  async openSearch(dir?: string): Promise<void> {
    if (dir !== undefined) {
      if (dir && this.deps.relOf(this.deps.uriOf(dir)) !== dir) {
        vscode.window.showErrorMessage(`Team SFTP: ค้นหาใน ${dir} ไม่ได้`);
        return;
      }
      const cached = await this.deps.getCachedConfig().catch(() => null); // config เสีย: ให้ตอนอ่านโฟลเดอร์แจ้ง error
      if (dir && cached?.ignored(dir)) {
        vscode.window.showErrorMessage(`Team SFTP: ${this.deps.ignoredMessage(dir)}`);
        return;
      }
      this.deps.tree.open(dir);
    }
    this.pendingFocus = true;
    await vscode.commands.executeCommand(`${RemoteSearchView.viewId}.focus`);
    this.focusInput();
  }

  private async toRel(query: string): Promise<string | undefined> {
    const q = query.trim();
    if (/^[a-z]:[\\/]/i.test(q)) return this.deps.relOf(vscode.Uri.file(q)); // path ในเครื่อง (Copy Path ของ VS Code)
    const cached = await this.deps.getCachedConfig().catch(() => null); // config เสีย: ยังตัด / นำหน้าและ URL ได้
    return pathFromQuery(q, cached?.cfg.remotePath ?? '');
  }

  /** Enter: เปิด path ที่วางมา หรือเปิดรายการที่ค้นเจอถ้าเหลือรายการเดียว */
  private async onEnter(query: string): Promise<void> {
    const { tree } = this.deps;
    tree.filter(query);
    const open = (rel: string, isDir: boolean) => vscode.commands.executeCommand(isDir ? 'teamSftp.openFolder' : 'teamSftp.openRemote', rel);
    if (/[\\/]/.test(query)) { // ชื่อไฟล์มี / ไม่ได้ = เป็น path
      const rel = await this.toRel(query);
      if (rel) await open(rel.replace(/\/$/, ''), rel.endsWith('/'));
      else vscode.window.showWarningMessage(`Team SFTP: ${query.trim()} ไม่ใช่ path ในโปรเจกต์นี้`);
      return;
    }
    const { matches } = tree;
    if (query.trim() && matches.length === 1) await open(matches[0].rel, matches[0].isDir);
  }

  private async onMessage(msg: unknown): Promise<void> {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as Record<string, unknown>;
    switch (m.type) {
      case 'ready':
        this.postState();
        if (this.pendingFocus) this.focusInput();
        return;
      case 'query':
        if (typeof m.value === 'string') this.deps.tree.filter(m.value);
        return;
      case 'enter':
        if (typeof m.value === 'string') await this.onEnter(m.value);
        return;
      case 'reload':
        this.deps.tree.refresh();
        return;
      case 'root':
        this.deps.tree.open('');
        return;
    }
  }
}

function renderSearchHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body {
    display: flex;
    flex-direction: column;
    padding: 8px 8px 0;
    color: var(--vscode-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  .search-row { display: flex; gap: 4px; align-items: center; }
  #q {
    flex: 1;
    min-width: 0;
    height: 26px;
    padding: 2px 6px;
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 2px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font: inherit;
  }
  #q::placeholder { color: var(--vscode-input-placeholderForeground); }
  #q:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .icon-btn {
    flex: none;
    width: 26px;
    height: 26px;
    padding: 0;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--vscode-icon-foreground, var(--vscode-foreground));
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
  .icon-btn:focus-visible, .scope-clear:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
  }
  .scope {
    display: none;
    align-items: center;
    gap: 4px;
    margin-top: 6px;
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
    font-size: 11px;
  }
  .scope.show { display: flex; }
  .scope-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .scope-clear {
    flex: none;
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    padding: 0 3px;
    font: inherit;
    line-height: 1;
  }
  .progress {
    height: 2px;
    margin-top: 6px;
    overflow: hidden;
    background: transparent;
    visibility: hidden;
  }
  .progress.show { visibility: visible; }
  .progress::after {
    content: '';
    display: block;
    width: 35%;
    height: 100%;
    background: var(--vscode-progressBar-background);
    animation: slide 1.1s linear infinite;
  }
  @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(300%); } }
  .meta {
    margin-top: 4px;
    overflow-wrap: anywhere;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    line-height: 1.35;
  }
  .meta.error { color: var(--vscode-errorForeground); }
</style>
</head>
<body>
  <div class="search-row">
    <input id="q" type="search" placeholder="ค้นหาใน /" aria-label="ค้นหาไฟล์และโฟลเดอร์ในโฟลเดอร์ที่เปิดอยู่" autocomplete="off" spellcheck="false" />
    <button id="reload" class="icon-btn" type="button" title="อ่านโฟลเดอร์นี้ใหม่" aria-label="อ่านโฟลเดอร์นี้ใหม่"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.5"/><path d="M12.5 2v2.8H9.7"/></svg></button>
  </div>
  <div id="scope" class="scope">
    <span id="scopePath" class="scope-path"></span>
    <button id="scopeClear" class="scope-clear" type="button" title="กลับไปโฟลเดอร์แรกสุด" aria-label="กลับไปโฟลเดอร์แรกสุด">×</button>
  </div>
  <div id="progress" class="progress" aria-hidden="true"></div>
  <div id="meta" class="meta" role="status"></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const input = $('q');
  let visit = -1;
  let timer;

  function render(s) {
    if (s.visit !== visit) { // เข้าโฟลเดอร์ใหม่: เริ่มค้นใหม่ (นอกนั้นห้ามทับข้อความที่กำลังพิมพ์)
      visit = s.visit;
      clearTimeout(timer);
      input.value = s.query;
    }
    input.placeholder = 'ค้นหาใน /' + s.dir;
    $('scope').classList.toggle('show', Boolean(s.dir));
    $('scopePath').textContent = $('scopePath').title = '/' + s.dir;
    $('progress').classList.toggle('show', s.status === 'loading');
    $('meta').classList.toggle('error', s.status === 'error');
    const q = s.query.trim();
    $('meta').textContent =
      /[\\\\/]/.test(q) ? 'กด Enter เพื่อเปิด path นี้'
      : s.status === 'loading' ? 'กำลังอ่านโฟลเดอร์นี้…'
      : s.status === 'error' ? 'อ่านโฟลเดอร์นี้ไม่สำเร็จ กด ↻ เพื่อลองใหม่'
      : s.status === 'idle' ? ''
      : !q ? s.total + ' รายการ'
      : s.found ? 'พบ ' + s.found + ' จาก ' + s.total + ' รายการ'
      : 'ไม่พบ "' + q + '" ในโฟลเดอร์นี้';
  }

  function send(type) {
    clearTimeout(timer);
    vscode.postMessage({ type, value: input.value });
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(send, input.value ? 60 : 0, 'query');
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      send('enter');
    } else if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      input.value = '';
      send('query');
    }
  });
  $('reload').addEventListener('click', () => vscode.postMessage({ type: 'reload' }));
  $('scopeClear').addEventListener('click', () => vscode.postMessage({ type: 'root' }));
  window.addEventListener('message', e => {
    if (e.data?.type === 'state') render(e.data.state);
    else if (e.data?.type === 'focus') { input.focus(); input.select(); }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
