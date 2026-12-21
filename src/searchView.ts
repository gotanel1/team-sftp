import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { Config } from './config';
import type { AppRunner } from './remoteExplorer';

export const SEARCH_LIMITS = { maxFiles: 5000, maxDirs: 500, maxCacheFiles: 20_000 };
export const MAX_RENDERED_RESULTS = 200;
export const PATH_LOOKUP_DELAY_MS = 300;

export type CachedConfigGetter = () => Promise<{ cfg: Config; ignored: (rel: string) => boolean } | null>;

export interface SearchStateSnapshot {
  query: string;
  startDir: string;
  status: 'idle' | 'scanning' | 'paused' | 'ready' | 'error';
  message: string;
  items: string[];
  totalMatches: number;
  totalFiles: number;
  truncated: boolean;
  canContinue: boolean;
  skippedDirs: number;
}

interface SearchDeps {
  context: vscode.ExtensionContext;
  run: AppRunner;
  getCachedConfig: CachedConfigGetter;
  relOf: (uri: vscode.Uri) => string | undefined;
  uriOf: (rel: string) => vscode.Uri;
  ignoredMessage: (rel: string) => string;
  /** ไฟล์ที่ตรงกับคำที่พิมพ์ ให้ Remote Explorer กรองตาม (undefined = ไม่ได้กรอง) */
  onFilter?: (files: string[] | undefined) => void;
}

interface CachedSearch {
  files: string[];
  at: number;
}

const searchCacheKey = (cfg: Config, startDir: string) =>
  startDir
    ? `teamSftp.search:${cfg.host}:${cfg.port}:${cfg.remotePath}:${startDir}`
    : `teamSftp.search:${cfg.host}:${cfg.port}:${cfg.remotePath}`;

export function filterSearchFiles(
  files: readonly string[],
  query: string,
  limit = MAX_RENDERED_RESULTS,
): { items: string[]; totalMatches: number } {
  const norm = query.trim().replace(/\\/g, '/').toLowerCase();
  if (!norm) return { items: files.slice(0, limit), totalMatches: files.length };
  const tokens = norm.split(/\s+/).filter(Boolean);
  const matched: { rel: string; rank: number }[] = [];
  for (const rel of files) {
    const lower = rel.toLowerCase();
    let ok = true;
    for (const t of tokens) {
      if (!lower.includes(t)) { ok = false; break; }
    }
    if (!ok) continue;
    const base = posix.basename(lower);
    const rank = base === norm ? 0 : base.startsWith(norm) ? 1 : tokens.every(t => base.includes(t)) ? 2 : 3;
    matched.push({ rel, rank });
  }
  matched.sort((a, b) => a.rank - b.rank || a.rel.length - b.rel.length);
  return { items: matched.slice(0, limit).map(m => m.rel), totalMatches: matched.length };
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

export class RemoteSearchView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'teamSftp.searchView';

  private view?: vscode.WebviewView;
  private viewDisposables: vscode.Disposable[] = [];
  private disposed = false;
  private scanId = 0;
  private cacheLoads = 0;
  private pendingFocus = false;

  private query = '';
  private querySeq = 0;
  private pathRel?: string; // query ที่เป็น path แปลงเป็น path ในโปรเจกต์แล้ว
  private direct?: string; // ไฟล์ตาม path ที่เจอบนเซิร์ฟเวอร์ แม้ยังไม่อยู่ในรายการที่อ่านไว้
  private lookingUp?: string;
  private startDir = '';
  private status: SearchStateSnapshot['status'] = 'idle';
  private message = '';
  private files: string[] = [];
  private pendingFiles: string[] = [];
  private skippedDirs: string[] = [];
  private queue: string[] = [];
  private fileLimit = SEARCH_LIMITS.maxFiles;
  private dirLimit = SEARCH_LIMITS.maxDirs;
  private dirsScanned = 0;

  constructor(private readonly deps: SearchDeps) {}

  dispose() {
    this.disposed = true;
    this.scanId++;
    this.disposeViewListeners();
    this.view = undefined;
  }

  private disposeViewListeners() {
    for (const d of this.viewDisposables) d.dispose();
    this.viewDisposables = [];
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.disposeViewListeners();
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = renderSearchHtml(randomBytes(16).toString('base64'));
    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage(msg => { void this.onMessage(msg); }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.disposeViewListeners();
          this.view = undefined;
        }
      }),
    );
  }

  snapshot(): SearchStateSnapshot {
    let { items, totalMatches } = filterSearchFiles(this.files, this.pathRel ?? this.query);
    if (this.direct && !this.files.includes(this.direct)) {
      items = [this.direct, ...items].slice(0, MAX_RENDERED_RESULTS);
      totalMatches++;
    }
    return {
      query: this.query,
      startDir: this.startDir,
      status: this.status,
      message: this.message,
      items,
      totalMatches,
      totalFiles: this.files.length,
      truncated: totalMatches > items.length,
      canContinue: this.status === 'paused',
      skippedDirs: this.skippedDirs.length,
    };
  }

  private postState() {
    if (this.disposed) return;
    const state = this.snapshot();
    this.deps.onFilter?.(state.query.trim() ? state.items : undefined);
    if (!this.view) return;
    void this.view.webview.postMessage({ type: 'state', state });
  }

  private focusInput() {
    if (!this.view || this.disposed) {
      this.pendingFocus = true;
      return;
    }
    this.pendingFocus = false;
    void this.view.webview.postMessage({ type: 'focus' });
  }

  private resetScanState(status: SearchStateSnapshot['status'] = 'idle', message = '') {
    this.direct = undefined;
    void this.lookupPath(this.querySeq); // รายการใหม่อาจยังอ่านไม่ถึงไฟล์นั้น: ถามเซิร์ฟเวอร์อีกรอบ
    this.status = status;
    this.message = message;
    this.files = [];
    this.pendingFiles = [];
    this.skippedDirs = [];
    this.queue = [];
    this.fileLimit = SEARCH_LIMITS.maxFiles;
    this.dirLimit = SEARCH_LIMITS.maxDirs;
    this.dirsScanned = 0;
  }

  reset() {
    this.scanId++;
    this.startDir = '';
    this.resetScanState('idle');
    if (this.disposed) return;
    this.deps.onFilter?.(undefined); // รายการไฟล์ของ config เก่าใช้ไม่ได้แล้ว
    if (this.view) {
      void this.tryLoadCache(this.scanId).then(() => this.postState());
    }
  }

  async openSearch(startDir = ''): Promise<void> {
    if (this.disposed) return;
    if (startDir && this.deps.relOf(this.deps.uriOf(startDir)) !== startDir) {
      vscode.window.showErrorMessage(`Team SFTP: ค้นหาใน ${startDir} ไม่ได้`);
      return;
    }
    try {
      const cached = await this.deps.getCachedConfig();
      if (startDir && cached?.ignored(startDir)) {
        vscode.window.showErrorMessage(`Team SFTP: ${this.deps.ignoredMessage(startDir)}`);
        return;
      }
    } catch {
      // ให้ run() จัดการ error ของ config ตอนสแกน
    }

    const sameScope = startDir === this.startDir;
    this.pendingFocus = true;
    await vscode.commands.executeCommand(`${RemoteSearchView.viewId}.focus`);
    if (this.disposed) return;

    if (sameScope && (this.status === 'ready' || this.status === 'scanning' || this.status === 'paused')) {
      this.postState();
      this.focusInput();
      return;
    }

    const id = ++this.scanId;
    this.startDir = startDir;
    this.resetScanState('idle');
    const loaded = await this.tryLoadCache(id);
    if (id !== this.scanId || this.disposed) return;
    if (loaded) {
      this.postState();
      this.focusInput();
      return;
    }
    this.focusInput();
    await this.startScan(false);
  }

  private async tryLoadCache(expectedScanId: number): Promise<boolean> {
    this.cacheLoads++;
    try {
      let cachedCfg: { cfg: Config; ignored: (rel: string) => boolean } | null;
      try {
        cachedCfg = await this.deps.getCachedConfig();
      } catch {
        return false;
      }
      if (!cachedCfg || expectedScanId !== this.scanId || this.disposed) return false;
      if (this.startDir && cachedCfg.ignored(this.startDir)) return false;

      const key = searchCacheKey(cachedCfg.cfg, this.startDir);
      const saved = this.deps.context.workspaceState.get<CachedSearch>(key);
      if (!saved || !Array.isArray(saved.files)) return false;

      const scopeLabel = this.startDir ? ` ใน /${this.startDir}` : '';
      // ignore อาจเพิ่มหลังเก็บรายการ (ไม่แก้ array เดิมใน workspaceState)
      this.files = saved.files.filter(rel => !cachedCfg!.ignored(rel));
      this.status = 'ready';
      this.message = `${this.files.length} ไฟล์${scopeLabel} · อ่านเมื่อ ${new Date(saved.at).toLocaleString()}`;
      return true;
    } finally {
      this.cacheLoads--;
    }
  }

  async reload(): Promise<void> {
    if (this.disposed) return;
    const id = ++this.scanId;
    let cleared = false;
    try {
      const cachedCfg = await this.deps.getCachedConfig();
      if (cachedCfg) {
        await this.deps.context.workspaceState.update(searchCacheKey(cachedCfg.cfg, this.startDir), undefined);
        cleared = true;
      }
    } catch {
      // ถ้าอ่าน config ไม่ได้ ให้ startScan ผ่าน run() แจ้ง error
    }
    if (id !== this.scanId || this.disposed) return;
    await this.startScan(!cleared);
  }

  stop() {
    if (this.status !== 'scanning') return;
    this.scanId++;
    const scopeLabel = this.startDir ? ` ใน /${this.startDir}` : '';
    this.status = 'ready';
    this.message = `หยุดแล้ว · พบ ${this.files.length} ไฟล์${scopeLabel} (ยังไม่ครบ)`;
    this.postState();
  }

  async continueScan(): Promise<void> {
    if (this.status !== 'paused' || this.disposed) return;
    this.fileLimit += SEARCH_LIMITS.maxFiles;
    this.dirLimit += SEARCH_LIMITS.maxDirs;
    const id = ++this.scanId;
    this.status = 'scanning';
    this.postState();
    await this.executeScan(id);
  }

  private async startScan(clearCacheInsideRun: boolean): Promise<void> {
    const id = ++this.scanId;
    this.resetScanState('scanning', `กำลังอ่าน /${this.startDir}…`);
    this.queue = [this.startDir];
    this.postState();
    await this.executeScan(id, clearCacheInsideRun);
  }

  private async executeScan(id: number, clearCacheInsideRun = false): Promise<void> {
    const startDir = this.startDir;
    const scopeLabel = startDir ? ` ใน /${startDir}` : '';
    const ok = await this.deps.run(async a => {
      if (id !== this.scanId || this.disposed) return true;
      if (startDir) {
        if (a.ignored(startDir)) throw new Error(this.deps.ignoredMessage(startDir));
        if (this.deps.relOf(this.deps.uriOf(startDir)) !== startDir) throw new Error(`ค้นหาใน ${startDir} ไม่ได้`);
      }
      const key = searchCacheKey(a.cfg, startDir);
      if (clearCacheInsideRun) {
        await this.deps.context.workspaceState.update(key, undefined);
        if (id !== this.scanId || this.disposed) return true;
      }

      let paused = false;
      let shownAt = 0;

      while (this.pendingFiles.length && this.files.length < this.fileLimit) {
        this.files.push(this.pendingFiles.shift()!);
      }
      if (this.pendingFiles.length) {
        paused = true;
      } else {
        while (this.queue.length && id === this.scanId && !this.disposed) {
          if (this.files.length >= this.fileLimit || this.dirsScanned >= this.dirLimit) {
            paused = true;
            break;
          }
          const dir = this.queue.shift()!;
          this.dirsScanned++;
          this.message = `กำลังอ่าน /${dir} · พบ ${this.files.length} ไฟล์ · อ่านแล้ว ${this.dirsScanned} โฟลเดอร์ · เหลือ ${this.queue.length} โฟลเดอร์`;
          if (Date.now() - shownAt > 500) {
            shownAt = Date.now();
            this.postState();
          }
          let entries;
          try {
            // ข้าม SIZE/MDTM (needStat: false) และข้าม CWD ซ้ำกับโฟลเดอร์ย่อย (checkDir: false) ลดภาระและ RTT บน FTP/FTPS
            entries = await a.ctx.remote.list(dir, { needStat: false, checkDir: dir === startDir });
          } catch (e) {
            if (dir === startDir) throw e;
            this.skippedDirs.push(dir);
            continue;
          }
          if (id !== this.scanId || this.disposed) return true;
          for (const e of entries) {
            if (a.ignored(e.rel)) continue;
            if (e.isDir) this.queue.push(e.rel);
            else if (this.files.length < this.fileLimit) this.files.push(e.rel);
            else this.pendingFiles.push(e.rel);
          }
          if (this.pendingFiles.length || (this.files.length >= this.fileLimit && this.queue.length)) {
            paused = true;
            break;
          }
          if (Date.now() - shownAt > 500 || !this.queue.length) {
            shownAt = Date.now();
            this.postState();
          }
        }
      }

      if (id !== this.scanId || this.disposed) return true; // ถูกหยุดหรือเปลี่ยนขอบเขต: ไม่เก็บรายการที่ไม่ครบ
      if (paused && (this.queue.length || this.pendingFiles.length)) {
        const remaining = this.queue.length
          ? `เหลือ ${this.queue.length} โฟลเดอร์`
          : `เหลืออีก ${this.pendingFiles.length} ไฟล์ในโฟลเดอร์นี้`;
        this.status = 'paused';
        this.message = `พบ ${this.files.length} ไฟล์${scopeLabel} (หยุดชั่วคราวเพื่อลดภาระเซิร์ฟเวอร์ · ${remaining})`;
        this.postState();
        return true;
      }

      this.files.sort();
      // ไม่เก็บ cache ถ้าขนาดใหญ่มาก กัน workspaceState (state.vscdb) บวม
      if (this.files.length <= SEARCH_LIMITS.maxCacheFiles) {
        await this.deps.context.workspaceState.update(key, { files: [...this.files], at: Date.now() });
      }
      if (id !== this.scanId || this.disposed) return true;
      this.status = 'ready';
      this.message = this.skippedDirs.length
        ? `${this.files.length} ไฟล์${scopeLabel} (ข้าม ${this.skippedDirs.length} โฟลเดอร์ที่อ่านไม่ได้)`
        : `${this.files.length} ไฟล์${scopeLabel}`;
      this.postState();
      return true;
    });

    if (id !== this.scanId || this.disposed) return;
    if (!ok) {
      this.status = 'error';
      this.message = `โหลดรายการไฟล์${scopeLabel}ไม่สำเร็จ`;
      this.postState();
    }
  }

  private async toRel(query: string): Promise<string | undefined> {
    const q = query.trim();
    if (/^[a-z]:[\\/]/i.test(q)) return this.deps.relOf(vscode.Uri.file(q)); // path ในเครื่อง (Copy Path ของ VS Code)
    let remotePath = '';
    try {
      remotePath = (await this.deps.getCachedConfig())?.cfg.remotePath ?? '';
    } catch {
      // config เสีย: ยังตัด / นำหน้าและ URL ได้
    }
    return pathFromQuery(q, remotePath);
  }

  /** path ที่พิมพ์ไม่อยู่ในรายการที่อ่านไว้ (ยังอ่านไม่ถึง หรือเพิ่งสร้างหลังเก็บรายการ): ถามเซิร์ฟเวอร์ตรงๆ ไฟล์เดียว */
  private async lookupPath(seq: number): Promise<void> {
    const rel = this.pathRel;
    if (!rel || rel.endsWith('/') || this.files.includes(rel)) return;
    if (this.startDir && !rel.startsWith(`${this.startDir}/`)) return;
    const key = `${seq}:${this.startDir}:${rel}`;
    if (this.lookingUp === key) return;
    this.lookingUp = key;
    let found;
    try {
      await new Promise(r => setTimeout(r, PATH_LOOKUP_DELAY_MS)); // รอพิมพ์จบ ไม่ stat ทุกตัวอักษร
      if (seq !== this.querySeq || this.disposed) return;
      found = await this.deps.run(async a =>
        a.ignored(rel) || this.deps.relOf(this.deps.uriOf(rel)) !== rel ? undefined : a.ctx.remote.stat(rel),
      );
    } finally {
      if (this.lookingUp === key) this.lookingUp = undefined;
    }
    if (seq !== this.querySeq || this.disposed || !found || this.files.includes(rel)) return;
    this.direct = rel;
    this.postState();
  }

  private async onMessage(msg: unknown): Promise<void> {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as Record<string, unknown>;
    switch (m.type) {
      case 'ready': {
        if (this.status === 'idle' && this.cacheLoads === 0) await this.tryLoadCache(this.scanId);
        this.postState();
        if (this.pendingFocus) this.focusInput();
        return;
      }
      case 'query': {
        if (typeof m.value !== 'string') return;
        this.query = m.value;
        const seq = ++this.querySeq;
        this.direct = undefined;
        this.pathRel = await this.toRel(m.value);
        if (seq !== this.querySeq || this.disposed) return;
        void this.lookupPath(seq);
        if (this.status === 'idle' && this.cacheLoads === 0 && m.value.trim()) {
          const id = this.scanId;
          const loaded = await this.tryLoadCache(id);
          if (id !== this.scanId || this.disposed) return;
          if (!loaded) {
            await this.startScan(false);
            return;
          }
        }
        this.postState();
        return;
      }
      case 'open': {
        if (typeof m.rel !== 'string' || !m.rel) return;
        await vscode.commands.executeCommand('teamSftp.openRemote', m.rel);
        return;
      }
      case 'reload':
        await this.reload();
        return;
      case 'continue':
        await this.continueScan();
        return;
      case 'stop':
        this.stop();
        return;
      case 'scan':
        if (this.status === 'idle' || this.status === 'error') await this.startScan(false);
        return;
      case 'clearScope': {
        if (!this.startDir) return;
        const id = ++this.scanId;
        this.startDir = '';
        this.resetScanState('idle');
        await this.tryLoadCache(id);
        if (id === this.scanId) this.postState();
        return;
      }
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
  .icon-btn:focus-visible, .action-btn:focus-visible, .scope-clear:focus-visible {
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
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    line-height: 1.35;
  }
  .meta.error { color: var(--vscode-errorForeground); }
  .action-btn {
    align-self: flex-start;
    padding: 3px 8px;
    border: none;
    border-radius: 2px;
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    font: inherit;
    cursor: pointer;
  }
  .action-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .action-btn.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  .action-btn.primary:hover { background: var(--vscode-button-hoverBackground); }
</style>
</head>
<body>
  <div class="search-row">
    <input id="q" type="search" placeholder="กรองชื่อไฟล์ หรือวาง path" aria-label="กรองไฟล์ใน Remote Explorer" autocomplete="off" spellcheck="false" />
    <button id="toggleBtn" class="icon-btn" type="button" title="โหลดรายการไฟล์ใหม่" aria-label="โหลดรายการไฟล์ใหม่"></button>
  </div>
  <div id="scope" class="scope">
    <span id="scopePath" class="scope-path"></span>
    <button id="scopeClear" class="scope-clear" type="button" title="กรองทั้งโปรเจกต์" aria-label="ล้างขอบเขตโฟลเดอร์">×</button>
  </div>
  <div id="progress" class="progress" aria-hidden="true"></div>
  <div id="meta" class="meta">
    <span id="statusText"></span>
    <button id="actionBtn" class="action-btn" type="button" hidden></button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const input = document.getElementById('q');
  const toggleBtn = document.getElementById('toggleBtn');
  const scopeEl = document.getElementById('scope');
  const scopePath = document.getElementById('scopePath');
  const scopeClear = document.getElementById('scopeClear');
  const progress = document.getElementById('progress');
  const meta = document.getElementById('meta');
  const statusText = document.getElementById('statusText');
  const actionBtn = document.getElementById('actionBtn');

  const ICON_RELOAD = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.5"/><path d="M12.5 2v2.8H9.7"/></svg>';
  const ICON_STOP = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>';

  let state = { query: '', startDir: '', status: 'idle', message: '', items: [], totalMatches: 0, totalFiles: 0, truncated: false, canContinue: false, skippedDirs: 0 };
  let initialized = false;
  let timer;

  function sendQuery(immediate) {
    clearTimeout(timer);
    if (immediate) {
      vscode.postMessage({ type: 'query', value: input.value });
    } else {
      timer = setTimeout(() => vscode.postMessage({ type: 'query', value: input.value }), 60);
    }
  }

  function render() {
    if (!initialized) {
      initialized = true;
      if (state.query && !input.value) input.value = state.query;
    }
    const scanning = state.status === 'scanning';
    input.placeholder = state.startDir ? 'กรองไฟล์ใน /' + state.startDir : 'กรองชื่อไฟล์ หรือวาง path';
    toggleBtn.innerHTML = scanning ? ICON_STOP : ICON_RELOAD;
    toggleBtn.title = scanning ? 'หยุดอ่านรายการไฟล์' : 'โหลดรายการไฟล์ใหม่';
    toggleBtn.setAttribute('aria-label', toggleBtn.title);

    scopeEl.classList.toggle('show', Boolean(state.startDir));
    scopePath.textContent = state.startDir ? '/' + state.startDir : '';
    scopePath.title = state.startDir ? '/' + state.startDir : '';

    progress.classList.toggle('show', scanning);
    meta.classList.toggle('error', state.status === 'error');

    const hasQuery = Boolean(input.value.trim());
    if (state.status === 'idle') {
      statusText.textContent = state.startDir
        ? 'ยังไม่ได้โหลดรายการไฟล์ใน /' + state.startDir
        : 'พิมพ์เพื่อกรองไฟล์ใน Remote Explorer';
    } else if (hasQuery && state.status !== 'scanning' && state.status !== 'error' && !state.totalMatches) {
      statusText.textContent = 'ไม่พบไฟล์ที่ตรงกับ "' + input.value.trim() + '"';
    } else if (hasQuery && state.truncated) {
      statusText.textContent = 'แสดง ' + state.items.length + ' จาก ' + state.totalMatches + ' ไฟล์ที่ตรง — พิมพ์เพิ่มเพื่อกรองให้แคบลง';
    } else if (hasQuery && state.status === 'ready') {
      statusText.textContent = 'พบ ' + state.totalMatches + ' จาก ' + state.totalFiles + ' ไฟล์' + (state.startDir ? ' ใน /' + state.startDir : '');
    } else {
      statusText.textContent = state.message;
    }

    actionBtn.className = 'action-btn';
    if (state.canContinue) {
      actionBtn.hidden = false;
      actionBtn.classList.add('primary');
      actionBtn.textContent = 'อ่านรายการไฟล์ต่อ';
      actionBtn.dataset.action = 'continue';
    } else if (state.status === 'idle') {
      actionBtn.hidden = false;
      actionBtn.textContent = 'โหลดรายการไฟล์';
      actionBtn.dataset.action = 'scan';
    } else if (state.status === 'error') {
      actionBtn.hidden = false;
      actionBtn.textContent = 'ลองใหม่';
      actionBtn.dataset.action = 'scan';
    } else {
      actionBtn.hidden = true;
      actionBtn.dataset.action = '';
    }

  }

  input.addEventListener('input', () => sendQuery(input.value === ''));
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (state.items.length === 1) {
        vscode.postMessage({ type: 'open', rel: state.items[0] }); // เหลือไฟล์เดียว: Enter เปิดเลย
      } else if (state.status === 'idle' || state.status === 'error') {
        vscode.postMessage({ type: 'scan' });
      }
    } else if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      input.value = '';
      sendQuery(true);
    }
  });

  toggleBtn.addEventListener('click', () => {
    vscode.postMessage({ type: state.status === 'scanning' ? 'stop' : 'reload' });
  });
  scopeClear.addEventListener('click', () => vscode.postMessage({ type: 'clearScope' }));
  actionBtn.addEventListener('click', () => {
    const action = actionBtn.dataset.action;
    if (action) vscode.postMessage({ type: action });
  });
  window.addEventListener('message', e => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'state') {
      state = msg.state;
      render();
    } else if (msg.type === 'focus') {
      input.focus();
      input.select();
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
