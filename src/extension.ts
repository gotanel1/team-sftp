import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { Config, parseConfig } from './config';
import { sha1 } from './conflict';
import { hasMarkers, isBinary } from './merge';
import { ConnectOptions, Remote, RemoteFs } from './remote';
import { FtpRemote } from './ftpRemote';
import { BaseStore } from './baseStore';
import { fetchRemote, tryUpload } from './transfer';
import { buildPlan, makeIgnore, pool, walkLocal, walkRemote } from './sync';
import { App, downloadFlow, isDirty, readLocal, serial, showDiff, uploadFlow, uploaded, writeLocal } from './ui';
import { Watcher } from './watcher';
import { RemoteTree } from './remoteExplorer';

const TEMPLATE = `{
  "host": "example.com",
  "port": 22,
  "username": "user",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  "ignore": ["node_modules"]
}
`;

type UriOf = (rel: string) => vscode.Uri;
const HOSTKEY_PREFIX = 'teamSftp.hostkey:';
const DIFF_SCHEME = 'team-sftp-diff';
const ignoredMessage = (rel: string) => `${rel} อยู่ใน ignore ของ sftp.json (หรือเป็นไฟล์ของระบบ) อัปโหลด/ดาวน์โหลดไม่ได้`;
const PLAIN_FTP_WARNING = 'FTP แบบไม่เข้ารหัส: รหัสผ่านและไฟล์ถูกส่งเป็นข้อความธรรมดา คนในเครือข่ายเดียวกันอ่านได้';
const isNotFound = (e: any) => e?.code === 'ENOENT' || e?.code === 'FileNotFound' || e?.name === 'EntryNotFound (FileSystemError)';
const secretKeyOf = (cfg: Config) => `teamSftp:${cfg.username}@${cfg.host}:${cfg.port}`;
const hostKeyOf = (cfg: Config) => (cfg.protocol === 'ftp' ? `${HOSTKEY_PREFIX}ftps:${cfg.host}:${cfg.port}` : `${HOSTKEY_PREFIX}${cfg.host}:${cfg.port}`);
const hostKeyLabel = (key: string) => key.slice(HOSTKEY_PREFIX.length);

export function activate(context: vscode.ExtensionContext) {
  const folder = vscode.workspace.workspaceFolders?.[0]; // shortcut: รองรับ workspace folder แรกเท่านั้น
  if (!folder) return;
  const root = folder.uri.fsPath;
  const cfgUri = vscode.Uri.joinPath(folder.uri, '.vscode', 'sftp.json');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'teamSftp.resolve';

  let warnedPlainFtp = false; // เตือนครั้งเดียวต่อ session (scope ใน activate)
  const warnPlainFtp = () => {
    if (warnedPlainFtp) return;
    warnedPlainFtp = true;
    vscode.window.showWarningMessage(`Team SFTP: ${PLAIN_FTP_WARNING} ถ้าเซิร์ฟเวอร์รองรับ ให้ตั้ง "secure": true ใน sftp.json`);
  };

  const diffContents = new Map<string, string>();
  const diffChanged = new vscode.EventEmitter<vscode.Uri>();
  const diffProvider: vscode.TextDocumentContentProvider = {
    onDidChange: diffChanged.event,
    provideTextDocumentContent: uri => diffContents.get(uri.path) ?? '',
  };
  const diffUri = (rel: string, content: Buffer): vscode.Uri => {
    const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${rel}` });
    diffContents.set(uri.path, content.toString('utf8'));
    diffChanged.fire(uri);
    return uri;
  };

  let disposed = false;
  let active = false;
  let activeResolved = false;
  const setActive = (v: boolean) => {
    active = v;
    activeResolved = true;
    void vscode.commands.executeCommand('setContext', 'teamSftp.active', v);
  };

  let app: App | undefined;
  let loading: Promise<App> | undefined;
  let gen = 0; // เพิ่มทุกครั้งที่ reset: app ที่สร้างเสร็จหลัง reset ใช้ config เก่า ต้องทิ้ง
  let cfgCache: { cfg: Config; ignored: (rel: string) => boolean } | null | undefined;
  const savingForUpload = new Set<string>();

  const relOf = (uri: vscode.Uri): string | undefined => {
    if (uri.scheme !== 'file') return;
    const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return !rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? undefined : rel;
  };
  const uriOf: UriOf = rel => vscode.Uri.joinPath(folder.uri, rel);

  const watcher = new Watcher(() => app, relOf, uriOf);

  const reset = () => {
    gen++;
    cfgCache = undefined;
    const old = app;
    app = undefined;
    loading = undefined;
    if (old) {
      old.ctx.remote.onOffline = undefined;
      void old.ctx.remote.end();
    }
    watcher.reset();
    status.text = '';
    status.tooltip = undefined;
    status.hide();
  };

  const getCachedConfig = async () => {
    if (cfgCache !== undefined) return cfgCache;
    const g = gen;
    let raw: Uint8Array;
    try {
      raw = await vscode.workspace.fs.readFile(cfgUri);
    } catch (e) {
      if (isNotFound(e)) { if (g === gen) cfgCache = null; return null; }
      throw e;
    }
    const parsed = parseConfig(Buffer.from(raw).toString('utf8'));
    const entry = { cfg: parsed, ignored: makeIgnore(parsed.ignore) };
    if (g === gen) cfgCache = entry;
    return entry;
  };

  const getApp = (): Promise<App> => {
    if (disposed) return Promise.reject(new Error('Extension disposed'));
    if (app) return Promise.resolve(app);
    if (!loading) {
      const g = gen;
      loading = createApp(context, root, cfgUri, status, diffUri, warnPlainFtp, a => !disposed && app === a).then(
        a => {
          if (disposed) { a.ctx.remote.onOffline = undefined; void a.ctx.remote.end(); throw new Error('Extension disposed'); }
          if (g !== gen) { a.ctx.remote.onOffline = undefined; void a.ctx.remote.end(); return getApp(); }
          app = a;
          a.refreshStatus();
          return a;
        },
        e => { if (g === gen) loading = undefined; throw e; },
      );
    }
    return loading;
  };

  const run = <T>(fn: (a: App) => Promise<T>): Promise<T | undefined> =>
    getApp().then(fn).catch(async (e: any) => {
      if (disposed) return undefined;
      const cur = app;
      const msg = String(e?.message ?? e);
      // รหัสผิด: ลืมรหัสที่เก็บไว้ ครั้งหน้าจะถามใหม่ (530 = FTP login ไม่ผ่าน ดูจาก code ไม่ใช่ข้อความ จึงไม่ไปตรงกับชื่อไฟล์)
      if ((/All configured authentication methods failed/i.test(msg) || e?.code === 530) && cur) {
        await context.secrets.delete(cur.secretKey);
        reset();
      }
      if (/verification failed|Host denied/i.test(msg)) {
        vscode.window.showErrorMessage('Team SFTP: host key ของเซิร์ฟเวอร์เปลี่ยน อาจมีคนดักข้อมูลอยู่ ถ้าตั้งใจเปลี่ยนเซิร์ฟเวอร์ ให้รัน "Team SFTP: Forget Host Key"');
        return undefined;
      }
      if (cur?.cfg.protocol === 'sftp' && /Connection lost before handshake/i.test(msg)) {
        // ต่อ TCP ได้แต่ปลายทางไม่ใช่ SSH เช่น พอร์ต 21 ของ FTP
        vscode.window.showErrorMessage(`Team SFTP: พอร์ต ${cur.cfg.port} ไม่ใช่ SSH/SFTP (พอร์ต 21 เป็นของ FTP) ลองตั้ง "port": 22 ใน sftp.json`);
        return undefined;
      }
      if (e?.tlsFailed) {
        vscode.window.showErrorMessage(`Team SFTP: เซิร์ฟเวอร์อาจไม่รองรับ FTPS (${msg}) ถ้าจำเป็นต้องใช้ ลองตั้ง "secure": false ใน sftp.json แต่ ${PLAIN_FTP_WARNING}`);
        return undefined;
      }
      vscode.window.showErrorMessage(`Team SFTP: ${msg}`);
      return undefined;
    });

  const activeRel = (): [string, vscode.TextDocument] | undefined => {
    const doc = vscode.window.activeTextEditor?.document;
    const rel = doc && relOf(doc.uri);
    if (!doc || !rel) { vscode.window.showWarningMessage('เปิดไฟล์ในโปรเจกต์ก่อน'); return; }
    return [rel, doc];
  };

  // อาร์กิวเมนต์จากเมนูคลิกขวา: Explorer ส่ง (uri, uris ที่เลือกไว้) ส่วน Remote Explorer ส่งรายการของ tree
  const targetsOf = async (arg: unknown, all: unknown): Promise<{ rel: string; isDir: boolean }[]> => {
    const out: { rel: string; isDir: boolean }[] = [];
    for (const x of Array.isArray(all) && all.length ? all : [arg]) {
      if (x instanceof vscode.Uri) {
        const rel = x.scheme === 'file' && path.relative(root, x.fsPath) === '' ? '' : relOf(x); // '' = ทั้งโปรเจกต์
        if (rel === undefined) continue;
        let isDir = rel === '';
        if (!isDir) {
          try {
            isDir = ((await vscode.workspace.fs.stat(x)).type & vscode.FileType.Directory) !== 0;
          } catch (e) {
            if (isNotFound(e)) throw new Error(`ไม่พบไฟล์หรือโฟลเดอร์ ${rel} ในเครื่อง`);
            throw e;
          }
        }
        out.push({ rel, isDir });
      } else if (typeof (x as any)?.rel === 'string' && relOf(uriOf((x as any).rel)) === (x as any).rel) {
        out.push({ rel: (x as any).rel, isDir: !!(x as any).isDir }); // ชื่อจากเซิร์ฟเวอร์: ต้องอยู่ในโปรเจกต์
      }
    }
    return out;
  };

  const initActive = (async () => {
    try {
      await vscode.workspace.fs.stat(cfgUri);
      if (!disposed && !activeResolved) setActive(true);
    } catch {
      if (!disposed && !activeResolved) setActive(false);
    }
  })();

  const tree = new RemoteTree(run, async () => { await initActive; return active; });
  const cfgWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.vscode/sftp.json'));
  const onCfgChanged = () => { setActive(true); reset(); tree.refresh(); };
  const onCfgDeleted = () => { setActive(false); reset(); tree.refresh(); };

  context.subscriptions.push(
    status,
    watcher,
    tree,
    diffChanged,
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffProvider),
    cfgWatcher,
    cfgWatcher.onDidCreate(onCfgChanged),
    cfgWatcher.onDidChange(onCfgChanged),
    cfgWatcher.onDidDelete(onCfgDeleted),
    vscode.window.registerTreeDataProvider('teamSftp.remote', tree),

    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc.uri.toString() === cfgUri.toString()) {
        setActive(true);
        reset();
        tree.refresh();
        return;
      }
      const rel = relOf(doc.uri);
      if (!rel || savingForUpload.has(rel)) return;
      void (async () => {
        if (app) {
          if (!app.cfg.uploadOnSave || app.ignored(rel)) return;
        } else {
          let cached: { cfg: Config; ignored: (rel: string) => boolean } | null;
          try {
            cached = await getCachedConfig();
          } catch (e: any) {
            if (!disposed) vscode.window.showErrorMessage(`Team SFTP: ${e?.message ?? e}`);
            return;
          }
          if (!cached || !cached.cfg.uploadOnSave || cached.ignored(rel)) return;
        }
        await run(a => (a.cfg.uploadOnSave && !a.ignored(rel) ? uploadFlow(a, rel, doc.uri, false) : Promise.resolve()));
      })();
    }),

    vscode.commands.registerCommand('teamSftp.config', async () => {
      let created = false;
      try {
        await vscode.workspace.fs.stat(cfgUri);
      } catch {
        await vscode.workspace.fs.writeFile(cfgUri, Buffer.from(TEMPLATE));
        created = true;
      }
      if (created) { setActive(true); reset(); tree.refresh(); }
      await vscode.window.showTextDocument(cfgUri);
    }),

    vscode.commands.registerCommand('teamSftp.upload', async (arg?: unknown, all?: unknown) => {
      if (arg) return run(async a => {
        const rels: string[] = [];
        for (const t of await targetsOf(arg, all)) {
          if (!t.isDir) {
            if (a.ignored(t.rel)) throw new Error(ignoredMessage(t.rel));
            try {
              await vscode.workspace.fs.stat(uriOf(t.rel));
            } catch (e) {
              if (isNotFound(e)) throw new Error(`ไม่พบไฟล์ ${t.rel} ในเครื่อง`);
              throw e;
            }
            rels.push(t.rel);
          } else {
            try {
              rels.push(...(await walkLocal(root, a.ignored, t.rel))); // walkLocal ข้ามไฟล์ใน ignore ให้แล้ว
            } catch (e) {
              if (isNotFound(e)) throw new Error(`ไม่พบโฟลเดอร์ ${t.rel || root} ในเครื่อง`);
              throw e;
            }
          }
        }
        await uploadMany(a, [...new Set(rels)], uriOf, savingForUpload);
        tree.refresh();
      });
      const cur = activeRel();
      if (!cur) return;
      const [rel, doc] = cur;
      await run(async a => {
        if (a.ignored(rel)) throw new Error(ignoredMessage(rel));
        // upload on save จะอัปโหลดให้เอง ถ้าเรียกซ้ำตรงนี้จะได้ conflict prompt สองรอบ
        const hookUploads = a.cfg.uploadOnSave && !a.pending.has(rel);
        if (doc.isDirty) {
          const saved = await doc.save();
          if (!saved || doc.isDirty) {
            vscode.window.showWarningMessage(`${rel} ยังไม่ได้ save ยกเลิกการอัปโหลด`);
            return;
          }
          if (hookUploads) return;
        }
        await uploadFlow(a, rel, doc.uri, true);
      });
    }),

    vscode.commands.registerCommand('teamSftp.download', async (arg?: unknown, all?: unknown) => {
      if (arg) return run(async a => {
        for (const t of await targetsOf(arg, all)) {
          if (t.isDir) await downloadFolder(a, uriOf, t.rel);
          else if (a.ignored(t.rel)) throw new Error(ignoredMessage(t.rel));
          else await downloadFlow(a, t.rel, uriOf(t.rel));
        }
        tree.refresh();
      });
      const cur = activeRel();
      if (cur) await run(async a => {
        if (a.ignored(cur[0])) throw new Error(ignoredMessage(cur[0]));
        await downloadFlow(a, cur[0], cur[1].uri);
      });
    }),

    vscode.commands.registerCommand('teamSftp.resolve', () =>
      run(async a => {
        const rels = [...new Set([...a.pending, ...a.unsent])];
        if (!rels.length && !a.changed.size) return vscode.window.showInformationMessage('ไม่มีไฟล์ที่ค้าง conflict หรือค้างอัปโหลด');
        const failed = await resolveUploads(a, rels, uriOf);
        for (const rel of [...a.changed]) {
          if (!a.changed.has(rel)) continue;
          try {
            await resolveChanged(a, rel, uriOf(rel));
          } catch (e: any) {
            failed.push(`${rel}: ${e?.message ?? e}`);
          }
        }
        reportFailed(failed);
      }),
    ),

    vscode.commands.registerCommand('teamSftp.syncFolder', () => run(a => syncFolder(a, uriOf))),
    vscode.commands.registerCommand('teamSftp.downloadFolder', () => run(a => downloadFolder(a, uriOf))),
    vscode.commands.registerCommand('teamSftp.refresh', () => tree.refresh()),
    vscode.commands.registerCommand('teamSftp.search', () =>
      run(async a => {
        // รายการเก่าเก็บใน workspaceState: เปิด VS Code ใหม่ก็ค้นได้ทันที ไม่ต้องอ่านทั้งเซิร์ฟเวอร์ใหม่
        const key = `teamSftp.search:${a.cfg.host}:${a.cfg.port}:${a.cfg.remotePath}`;
        const saved = context.workspaceState.get<{ files: string[]; at: number }>(key);
        const savedFiles = saved ? saved.files.filter(rel => !a.ignored(rel)) : undefined; // ignore อาจเพิ่มหลังเก็บรายการ (ไม่แก้ array เดิม)
        const reload = { label: '$(refresh) โหลดรายการไฟล์ใหม่', description: '', alwaysShow: true };
        const item = (rel: string) => ({ label: path.posix.basename(rel), description: rel });
        const qp = vscode.window.createQuickPick<vscode.QuickPickItem>();
        qp.matchOnDescription = true;
        qp.placeholder = 'ค้นหาชื่อไฟล์บนเซิร์ฟเวอร์';
        let closed = false;
        qp.onDidHide(() => { closed = true; qp.dispose(); });
        qp.onDidAccept(async () => {
          const pick = qp.selectedItems[0];
          if (pick === reload) {
            qp.hide();
            await context.workspaceState.update(key, undefined);
            void vscode.commands.executeCommand('teamSftp.search');
            return;
          }
          if (pick?.description) {
            qp.hide();
            void vscode.commands.executeCommand('teamSftp.openRemote', pick.description);
          }
        });
        if (saved && savedFiles) {
          qp.items = [reload, ...savedFiles.map(item)];
          qp.title = `${savedFiles.length} ไฟล์ · อ่านเมื่อ ${new Date(saved.at).toLocaleString()} (ไฟล์ใหม่ไม่ขึ้น? เลือก โหลดรายการไฟล์ใหม่)`;
          qp.show();
          return;
        }
        // ยังไม่มีรายการ: เปิดช่องค้นหาทันทีแล้วทยอยใส่ไฟล์ทีละโฟลเดอร์ (โฟลเดอร์ตื้นก่อน) ค้นได้ระหว่างรอ
        qp.busy = true;
        qp.show();
        const files: string[] = [];
        const skippedDirs: string[] = [];
        const queue = [''];
        let shownAt = 0;
        try {
          while (queue.length && !closed) {
            const dir = queue.shift()!;
            qp.title = `กำลังอ่าน /${dir} · พบ ${files.length} ไฟล์ · เหลือ ${queue.length} โฟลเดอร์ (ช้าที่ไหน ใส่ใน ignore ได้)`;
            let entries;
            try {
              entries = await a.ctx.remote.list(dir);
            } catch (e) {
              if (dir === '') throw e;
              skippedDirs.push(dir);
              continue;
            }
            for (const e of entries) {
              if (a.ignored(e.rel)) continue;
              if (e.isDir) queue.push(e.rel);
              else files.push(e.rel);
            }
            if (Date.now() - shownAt > 500 || !queue.length) { shownAt = Date.now(); qp.items = files.map(item); } // อัปเดตทุกครึ่งวินาที ไม่ให้รายการกระตุก
          }
        } catch (e) {
          if (!closed) qp.hide();
          throw e;
        }
        if (closed) return; // ปิดก่อนอ่านเสร็จ: ไม่เก็บรายการที่ไม่ครบ
        files.sort();
        void context.workspaceState.update(key, { files, at: Date.now() });
        qp.busy = false;
        qp.items = [reload, ...files.map(item)];
        qp.title = skippedDirs.length
          ? `${files.length} ไฟล์ (ข้าม ${skippedDirs.length} โฟลเดอร์ที่อ่านไม่ได้)`
          : `${files.length} ไฟล์`;
      }),
    ),

    vscode.commands.registerCommand('teamSftp.openRemote', (rel: string) =>
      run(async a => {
        const uri = uriOf(rel);
        // rel มาจาก tree แต่คำสั่งนี้เรียกจากที่อื่นได้ ต้องอยู่ในโปรเจกต์และไม่ถูก ignore
        if (relOf(uri) !== rel || a.ignored(rel)) throw new Error(`เปิด ${rel} ไม่ได้`);
        // คลิก = ดาวน์โหลด + สร้าง base เสมอ downloadFlow เตือนเองถ้าในเครื่องมีงานที่ยังไม่ได้อัปโหลด
        await downloadFlow(a, rel, uri);
        await vscode.commands.executeCommand('vscode.open', uri);
      }),
    ),

    vscode.commands.registerCommand('teamSftp.forgetHostKey', async () => {
      const keys = context.globalState.keys().filter(k => k.startsWith(HOSTKEY_PREFIX) && context.globalState.get(k) !== undefined);
      if (!keys.length) {
        vscode.window.showInformationMessage('ไม่มี host key ที่บันทึกไว้');
        return;
      }
      let currentKey: string | undefined;
      try {
        const cfg = app?.cfg ?? (await getCachedConfig())?.cfg;
        if (cfg) currentKey = hostKeyOf(cfg);
      } catch { /* ignore invalid sftp.json */ }

      if (keys.length === 1) {
        const k = keys[0];
        await context.globalState.update(k, undefined);
        if (!currentKey || k === currentKey) reset();
        vscode.window.showInformationMessage(`ลืม host key ของ ${hostKeyLabel(k)} แล้ว จะจำใหม่ตอนเชื่อมต่อครั้งถัดไป`);
        return;
      }

      type KeyItem = vscode.QuickPickItem & { key?: string; all?: boolean };
      const sorted = [...keys].sort((x, y) => (x === currentKey ? -1 : y === currentKey ? 1 : x.localeCompare(y)));
      const items: KeyItem[] = [
        ...sorted.map(k => ({
          label: hostKeyLabel(k),
          description: k === currentKey ? 'โปรเจกต์นี้' : undefined,
          key: k,
        })),
        { label: '$(trash) ลืมทั้งหมด', description: `${keys.length} เซิร์ฟเวอร์`, all: true },
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'เลือก host key ที่ต้องการลืม' });
      if (!pick) return;
      if (pick.all) {
        for (const k of keys) await context.globalState.update(k, undefined);
        reset();
        vscode.window.showInformationMessage(`ลืม host key ทั้งหมด (${keys.length} เซิร์ฟเวอร์) แล้ว จะจำใหม่ตอนเชื่อมต่อครั้งถัดไป`);
      } else if (pick.key) {
        await context.globalState.update(pick.key, undefined);
        if (!currentKey || pick.key === currentKey) reset();
        vscode.window.showInformationMessage(`ลืม host key ของ ${hostKeyLabel(pick.key)} แล้ว จะจำใหม่ตอนเชื่อมต่อครั้งถัดไป`);
      }
    }),

    vscode.commands.registerCommand('teamSftp.forgetPassword', async () => {
      let cfg: Config | undefined;
      try {
        cfg = app?.cfg ?? (await getCachedConfig())?.cfg;
      } catch (e: any) {
        vscode.window.showErrorMessage(`Team SFTP: ${e?.message ?? e}`);
        return;
      }
      if (!cfg) {
        vscode.window.showWarningMessage('Team SFTP: ไม่พบ .vscode/sftp.json');
        return;
      }
      await context.secrets.delete(secretKeyOf(cfg));
      reset();
      vscode.window.showInformationMessage(`ลืมรหัสผ่านของ ${cfg.username}@${cfg.host}:${cfg.port} แล้ว จะถามใหม่ตอนเชื่อมต่อครั้งถัดไป`);
    }),

    { dispose: () => { disposed = true; diffContents.clear(); reset(); } },
  );
}

export function deactivate() {}

async function createApp(
  context: vscode.ExtensionContext,
  root: string,
  cfgUri: vscode.Uri,
  status: vscode.StatusBarItem,
  diffUri: (rel: string, content: Buffer) => vscode.Uri,
  warnPlainFtp: () => void,
  isCurrent: (a: App) => boolean,
): Promise<App> {
  const cfg = parseConfig(Buffer.from(await vscode.workspace.fs.readFile(cfgUri)).toString('utf8'));
  const secretKey = secretKeyOf(cfg);
  const password = async () => {
    let pw = await context.secrets.get(secretKey);
    if (!pw) {
      pw = await vscode.window.showInputBox({ prompt: `รหัสผ่าน ${cfg.protocol.toUpperCase()} ของ ${cfg.username}@${cfg.host}`, password: true, ignoreFocusOut: true });
      if (!pw) throw new Error('ยกเลิกการใส่รหัสผ่าน');
      await context.secrets.store(secretKey, pw);
    }
    return pw;
  };

  let remote: RemoteFs;
  if (cfg.protocol === 'ftp') {
    // key แยกจาก host key ของ SFTP แต่ขึ้นต้นเหมือนกัน Forget Host Key จึงลบให้ด้วย
    const trust = trustOnFirstUse(context, hostKeyOf(cfg));
    remote = new FtpRemote({ host: cfg.host, port: cfg.port, username: cfg.username, password: await password(), secure: cfg.secure, certVerifier: trust }, cfg.remotePath);
    if (!cfg.secure) warnPlainFtp();
  } else {
    const trust = trustOnFirstUse(context, hostKeyOf(cfg));
    const opts: ConnectOptions = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      hostVerifier: (key: Buffer) => trust(createHash('sha256').update(key).digest('base64')),
    };
    if (cfg.privateKeyPath) opts.privateKey = await readFile(path.resolve(root, cfg.privateKeyPath.replace(/^~(?=$|[\\/])/, os.homedir())));
    else opts.password = await password();
    remote = new Remote(opts, cfg.remotePath);
  }

  const storageDir = (context.storageUri ?? context.globalStorageUri).fsPath;
  const user = cfg.user ?? (await gitUser(root)) ?? os.userInfo().username;
  let offline = false;
  const a: App = {
    cfg,
    root,
    storageDir,
    secretKey,
    pending: new Set(),
    changed: new Set(),
    unsent: new Set(),
    prompting: new Set(),
    ignored: makeIgnore(cfg.ignore),
    diffUri,
    ctx: { remote, bases: new BaseStore(path.join(storageDir, 'bases', sha1(Buffer.from(`${cfg.host}:${cfg.port}:${cfg.remotePath}`)))), user },
    refreshStatus() {
      if (!isCurrent(a)) return;
      const n = a.pending.size;
      const u = a.unsent.size;
      const c = a.changed.size;
      status.text = offline ? '$(debug-disconnect) SFTP ออฟไลน์'
        : n ? `$(warning) SFTP conflict ${n}`
        : u ? `$(cloud-upload) SFTP ค้างอัปโหลด ${u}`
        : c ? `$(warning) SFTP ${c}` : '$(cloud) SFTP';
      const lines = [
        ...(n ? ['ค้าง conflict (กดเพื่อจัดการ):', ...a.pending] : []),
        ...(u ? ['ยังไม่ได้อัปโหลด (กดเพื่อลองใหม่):', ...a.unsent] : []),
        ...(c ? ['ถูกแก้บนเซิร์ฟเวอร์ (กดเพื่อจัดการ):', ...a.changed] : []),
      ];
      status.tooltip = lines.length ? lines.join('\n') : `${cfg.username}@${cfg.host} (${user})`;
      status.show();
    },
  };
  remote.onOffline = v => { offline = v; a.refreshStatus(); };
  return a;
}

/** TOFU: จำ fingerprint ครั้งแรก ครั้งต่อไปต้องตรง (host key ของ SSH และใบรับรองของ FTPS ใช้ร่วมกัน) */
export function trustOnFirstUse(context: vscode.ExtensionContext, id: string): (fingerprint: string | undefined) => boolean {
  let known = context.globalState.get<string>(id);
  return fp => {
    if (!fp) return false;
    if (!known) { known = fp; void context.globalState.update(id, fp); }
    return fp === known;
  };
}

async function gitUser(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('git', ['config', 'user.name'], { cwd, timeout: 3000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** รันทีละไฟล์ใน pool โดยไม่ให้ไฟล์เดียวที่พังหยุดไฟล์อื่น คืนรายการที่พังไว้สรุปตอนท้าย */
async function poolEach(
  items: string[],
  tick: () => void,
  fn: (rel: string) => Promise<void>,
  token?: vscode.CancellationToken,
): Promise<string[]> {
  const failed: string[] = [];
  await pool(items, 4, async rel => {
    if (token?.isCancellationRequested) return;
    try {
      await fn(rel);
    } catch (e: any) {
      failed.push(`${rel}: ${e?.message ?? e}`);
    }
    tick();
  });
  return failed;
}

function reportFailed(failed: string[]) {
  if (!failed.length) return;
  vscode.window.showWarningMessage(`Team SFTP: ข้าม/ไม่สำเร็จ ${failed.length} รายการ`, { modal: true, detail: failed.slice(0, 20).join('\n') });
}

async function resolveUploads(a: App, rels: string[], uriOf: UriOf): Promise<string[]> {
  const failed: string[] = [];
  for (const rel of rels) {
    try {
      await uploadFlow(a, rel, uriOf(rel), true);
    } catch (e: any) {
      if (isNotFound(e)) { a.pending.delete(rel); a.unsent.delete(rel); a.refreshStatus(); continue; } // ไฟล์ถูกลบในเครื่องแล้ว
      failed.push(`${rel}: ${e?.message ?? e}`); // ไฟล์เดียวพังไม่หยุดไฟล์อื่น
    }
  }
  return failed;
}

async function resolveChanged(a: App, rel: string, uri: vscode.Uri): Promise<void> {
  for (;;) {
    const pick = await vscode.window.showInformationMessage(`${rel} ถูกแก้บนเซิร์ฟเวอร์`, 'ดู diff', 'ดาวน์โหลด', 'ไม่สนใจ');
    if (pick === 'ดู diff') {
      const remote = await fetchRemote(a.ctx, rel);
      await showDiff(a, rel, uri, remote.data);
      continue;
    }
    if (pick === 'ดาวน์โหลด') {
      await downloadFlow(a, rel, uri);
    } else if (pick === 'ไม่สนใจ') {
      a.changed.delete(rel);
      a.refreshStatus();
    }
    return;
  }
}

/** อัปโหลดหลายไฟล์ผ่าน tryUpload (ตรวจ conflict) ไฟล์ที่ชนส่งให้ conflict() ไว้ถามทีละไฟล์ทีหลัง */
async function uploadPool(
  a: App,
  rels: string[],
  tick: () => void,
  conflict: (rel: string) => void,
  token?: vscode.CancellationToken,
): Promise<{ failed: string[]; uploadedCount: number }> {
  let uploadedCount = 0;
  const failed = await poolEach(rels, tick, async rel => {
    // อ่านไฟล์ในคิวของไฟล์นั้น: งาน save ที่รออยู่ก่อนอาจเปลี่ยนไฟล์ไปแล้ว
    const r = await serial(rel, async () => {
      const local = await readFile(path.join(a.root, rel));
      return !isBinary(local) && hasMarkers(local.toString('utf8')) ? undefined : tryUpload(a.ctx, rel, local);
    });
    if (r?.kind !== 'uploaded') return conflict(rel);
    uploadedCount++;
    uploaded(a, rel);
  }, token);
  return { failed, uploadedCount };
}

/** Upload จากเมนูคลิกขวา: อัปโหลดทั้งหมดที่ไม่ชน แล้วค่อยถามไฟล์ที่ชนทีละไฟล์ */
async function uploadMany(a: App, rels: string[], uriOf: UriOf, savingForUpload: Set<string>) {
  if (!rels.length) return vscode.window.showInformationMessage('ไม่มีไฟล์ให้อัปโหลด (ไฟล์ในโฟลเดอร์อยู่ใน ignore หมด)');
  const dirtyFailed: string[] = [];
  const ready: string[] = [];
  for (const rel of rels) {
    const uri = uriOf(rel);
    const doc = vscode.workspace.textDocuments.find(d => d.isDirty && d.uri.toString() === uri.toString());
    if (doc) {
      let saved = false;
      savingForUpload.add(rel);
      try {
        saved = Boolean(await doc.save?.());
      } catch {
        saved = false;
      } finally {
        savingForUpload.delete(rel);
      }
      if (!saved || isDirty(uri)) {
        dirtyFailed.push(`${rel}: มีการแก้ที่ยังไม่ได้ save (ข้ามเพื่อไม่อัปโหลดไฟล์เก่า)`);
        continue;
      }
    }
    ready.push(rel);
  }
  if (!ready.length) {
    reportFailed(dirtyFailed);
    return;
  }

  const conflicts: string[] = [];
  let cancelled = false;
  const { failed, uploadedCount } = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Team SFTP: กำลังอัปโหลด', cancellable: true },
    async (p, token) => {
      let done = 0;
      const res = await uploadPool(a, ready, () => p.report({ message: `${++done}/${ready.length}` }), rel => {
        conflicts.push(rel);
        a.pending.add(rel);
        a.refreshStatus();
      }, token);
      if (token.isCancellationRequested) cancelled = true;
      return res;
    },
  );
  a.refreshStatus();
  vscode.window.setStatusBarMessage(
    cancelled
      ? `Team SFTP: ยกเลิกการอัปโหลด (อัปโหลดแล้ว ${uploadedCount}/${ready.length} ไฟล์)`
      : `Team SFTP: อัปโหลด ${uploadedCount}/${ready.length} ไฟล์`,
    5000,
  );
  reportFailed([...dirtyFailed, ...failed]);
  if (cancelled) return;
  conflicts.sort();
  reportFailed(await resolveUploads(a, conflicts, uriOf));
}

async function syncFolder(a: App, uriOf: UriOf) {
  const progress = { location: vscode.ProgressLocation.Notification, cancellable: true };
  const walkErrors: string[] = [];
  const onError = (dir: string, err: unknown) => walkErrors.push(`${dir}: ${(err as any)?.message ?? err}`);
  let scanCancelled = false;
  const plan = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังเทียบไฟล์…' }, async (_p, token) => {
    const res = await buildPlan(a.ctx, a.root, a.ignored, onError);
    if (token.isCancellationRequested) scanCancelled = true;
    return res;
  });
  if (scanCancelled) return;
  const work = plan.upload.length + plan.download.length + plan.conflict.length;
  if (!work) {
    reportFailed(walkErrors);
    if (plan.deleted.length) {
      await vscode.window.showInformationMessage(
        `ไม่มีไฟล์ต้องอัปโหลดหรือดาวน์โหลด แต่มี ${plan.deleted.length} ไฟล์ที่ถูกลบฝั่งเดียว (ข้าม ไม่ลบให้)`,
        { modal: true, detail: plan.deleted.slice(0, 20).join('\n') },
      );
      return;
    }
    vscode.window.showInformationMessage('ไฟล์ตรงกับเซิร์ฟเวอร์หมดแล้ว');
    return;
  }
  const summary = `อัปโหลด ${plan.upload.length} · ดาวน์โหลด ${plan.download.length} · conflict ${plan.conflict.length}`;
  const detailParts: string[] = [];
  if (plan.deleted.length) detailParts.push(`ถูกลบฝั่งเดียว ${plan.deleted.length} ไฟล์ (ข้าม ไม่ลบให้):\n${plan.deleted.slice(0, 20).join('\n')}`);
  if (walkErrors.length) detailParts.push(`ข้ามโฟลเดอร์ที่อ่านไม่ได้ ${walkErrors.length} รายการ:\n${walkErrors.slice(0, 20).join('\n')}`);
  const detail = detailParts.length ? detailParts.join('\n\n') : undefined;
  if ((await vscode.window.showInformationMessage(summary, { modal: true, detail }, 'เริ่ม sync')) !== 'เริ่ม sync') return;

  const conflicts: string[] = [];
  const conflict = (rel: string) => {
    conflicts.push(rel);
    a.pending.add(rel); // ถ้าเลิกกลางทางยังเห็นใน status bar (pending อยู่ในหน่วยความจำ ปิด VS Code แล้วหาย)
    a.refreshStatus();
  };
  let syncCancelled = false;
  const failed = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลัง sync' }, async (p, token) => {
    let done = 0;
    const tick = () => p.report({ message: `${++done}/${work}` });
    const up = await uploadPool(a, [...plan.upload, ...plan.conflict], tick, conflict, token);
    if (token.isCancellationRequested) { syncCancelled = true; return up.failed; }
    const down = await poolEach(plan.download, tick, rel =>
      serial(rel, async () => {
        const uri = uriOf(rel);
        const remote = await fetchRemote(a.ctx, rel);
        // ตรวจใหม่ตอนจะเขียน: ไฟล์ในเครื่องอาจถูกแก้หลังเทียบไฟล์
        const local = await readLocal(uri);
        if (local && sha1(local) !== (await a.ctx.bases.get(rel))?.hash) return conflict(rel);
        await writeLocal(a, rel, uri, remote.data, remote); // editor ที่ยังไม่ save → DirtyError → เข้ารายการข้าม
      }),
      token,
    );
    if (token.isCancellationRequested) syncCancelled = true;
    return [...up.failed, ...down];
  });
  a.refreshStatus();
  reportFailed([...walkErrors, ...failed]);
  if (syncCancelled) return;
  conflicts.sort();
  reportFailed(await resolveUploads(a, conflicts, uriOf)); // ที่ไม่ได้จัดการยังค้างใน pending
}

async function downloadFolder(a: App, uriOf: UriOf, dir = '') {
  const progress = { location: vscode.ProgressLocation.Notification, cancellable: true };
  const walkErrors: string[] = [];
  const onError = (d: string, err: unknown) => walkErrors.push(`${d}: ${(err as any)?.message ?? err}`);
  let scanCancelled = false;
  const map = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังอ่านรายการไฟล์…' }, async (_p, token) => {
    const res = await walkRemote(a.ctx.remote, a.ignored, dir, new Map(), onError);
    if (token.isCancellationRequested) scanCancelled = true;
    return res;
  });
  if (scanCancelled) return;
  const all = [...map.keys()];
  const skipped = new Set(all.filter(rel => a.pending.has(rel) || isDirty(uriOf(rel))));
  const files = all.filter(rel => !skipped.has(rel));
  if (!files.length) {
    reportFailed(walkErrors);
    const msg = skipped.size
      ? `ไม่มีไฟล์ให้ดาวน์โหลด (ข้าม ${skipped.size} ไฟล์ที่ยังไม่ได้ save หรือค้าง conflict)`
      : `ไม่มีไฟล์ให้ดาวน์โหลด${dir ? ` ใน ${dir}` : ''}`;
    vscode.window.showInformationMessage(msg);
    return;
  }
  const skipNote = skipped.size ? `\n\nข้าม ${skipped.size} ไฟล์ที่ยังไม่ได้ save หรือค้าง conflict:\n${[...skipped].slice(0, 20).join('\n')}` : '';
  const errNote = walkErrors.length ? `\n\nข้ามโฟลเดอร์ที่อ่านไม่ได้ ${walkErrors.length} รายการ:\n${walkErrors.slice(0, 20).join('\n')}` : '';
  const ok = await vscode.window.showWarningMessage(
    `ดาวน์โหลด ${files.length} ไฟล์${dir ? ` ใน ${dir}` : ''} จากเซิร์ฟเวอร์?`,
    { modal: true, detail: `ไฟล์ในเครื่องที่ชื่อซ้ำจะถูกเขียนทับด้วยของบนเซิร์ฟเวอร์ ดาวน์โหลดแล้วจะได้ base ของทุกไฟล์${skipNote}${errNote}` },
    'ดาวน์โหลด',
  );
  if (ok !== 'ดาวน์โหลด') return;
  const failed = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังดาวน์โหลด' }, async (p, token) => {
    let done = 0;
    return poolEach(files, () => p.report({ message: `${++done}/${files.length}` }), rel =>
      serial(rel, async () => {
        const remote = await fetchRemote(a.ctx, rel);
        await writeLocal(a, rel, uriOf(rel), remote.data, remote);
      }),
      token,
    );
  });
  a.refreshStatus();
  reportFailed([...walkErrors, ...failed]);
}
