import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { parseConfig } from './config';
import { sha1 } from './conflict';
import { hasMarkers, isBinary } from './merge';
import { ConnectOptions, Remote, RemoteFs } from './remote';
import { FtpRemote } from './ftpRemote';
import { BaseStore } from './baseStore';
import { fetchRemote, tryUpload } from './transfer';
import { buildPlan, makeIgnore, pool, walkLocal, walkRemote } from './sync';
import { App, downloadFlow, isDirty, readLocal, serial, uploadFlow, uploaded, writeLocal } from './ui';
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
const ignoredMessage = (rel: string) => `${rel} อยู่ใน ignore ของ sftp.json (หรือเป็นไฟล์ของระบบ) อัปโหลด/ดาวน์โหลดไม่ได้`;
const PLAIN_FTP_WARNING = 'FTP แบบไม่เข้ารหัส: รหัสผ่านและไฟล์ถูกส่งเป็นข้อความธรรมดา คนในเครือข่ายเดียวกันอ่านได้';
let warnedPlainFtp = false; // เตือนครั้งเดียวต่อ session

export function activate(context: vscode.ExtensionContext) {
  const folder = vscode.workspace.workspaceFolders?.[0]; // shortcut: รองรับ workspace folder แรกเท่านั้น
  if (!folder) return;
  const root = folder.uri.fsPath;
  const cfgUri = vscode.Uri.joinPath(folder.uri, '.vscode', 'sftp.json');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'teamSftp.resolve';

  let app: App | undefined;
  let loading: Promise<App> | undefined;
  let gen = 0; // เพิ่มทุกครั้งที่ reset: app ที่สร้างเสร็จหลัง reset ใช้ config เก่า ต้องทิ้ง
  const getApp = (): Promise<App> => {
    if (app) return Promise.resolve(app);
    if (!loading) {
      const g = gen;
      loading = createApp(context, root, cfgUri, status).then(
        a => {
          if (g !== gen) { void a.ctx.remote.end(); return getApp(); }
          return (app = a);
        },
        e => { if (g === gen) loading = undefined; throw e; },
      );
    }
    return loading;
  };
  const reset = () => { gen++; void app?.ctx.remote.end(); app = undefined; loading = undefined; };

  const relOf = (uri: vscode.Uri): string | undefined => {
    if (uri.scheme !== 'file') return;
    const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return !rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? undefined : rel;
  };
  const uriOf: UriOf = rel => vscode.Uri.joinPath(folder.uri, rel);

  const run = (fn: (a: App) => Promise<unknown>) =>
    getApp().then(fn).catch(async (e: any) => {
      const msg = String(e?.message ?? e);
      // รหัสผิด: ลืมรหัสที่เก็บไว้ ครั้งหน้าจะถามใหม่ (530 = FTP login ไม่ผ่าน ดูจาก code ไม่ใช่ข้อความ จึงไม่ไปตรงกับชื่อไฟล์)
      if ((/All configured authentication methods failed/i.test(msg) || e?.code === 530) && app) { await context.secrets.delete(app.secretKey); reset(); }
      if (/verification failed|Host denied/i.test(msg)) {
        vscode.window.showErrorMessage('Team SFTP: host key ของเซิร์ฟเวอร์เปลี่ยน อาจมีคนดักข้อมูลอยู่ ถ้าตั้งใจเปลี่ยนเซิร์ฟเวอร์ ให้รัน "Team SFTP: Forget Host Key"');
        return;
      }
      if (app?.cfg.protocol === 'sftp' && /Connection lost before handshake/i.test(msg)) {
        // ต่อ TCP ได้แต่ปลายทางไม่ใช่ SSH เช่น พอร์ต 21 ของ FTP
        vscode.window.showErrorMessage(`Team SFTP: พอร์ต ${app.cfg.port} ไม่ใช่ SSH/SFTP (พอร์ต 21 เป็นของ FTP) ลองตั้ง "port": 22 ใน sftp.json`);
        return;
      }
      if (e?.tlsFailed) {
        vscode.window.showErrorMessage(`Team SFTP: เซิร์ฟเวอร์อาจไม่รองรับ FTPS (${msg}) ถ้าจำเป็นต้องใช้ ลองตั้ง "secure": false ใน sftp.json แต่ ${PLAIN_FTP_WARNING}`);
        return;
      }
      vscode.window.showErrorMessage(`Team SFTP: ${msg}`);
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
        out.push({ rel, isDir: rel === '' || ((await vscode.workspace.fs.stat(x)).type & vscode.FileType.Directory) !== 0 });
      } else if (typeof (x as any)?.rel === 'string' && relOf(uriOf((x as any).rel)) === (x as any).rel) {
        out.push({ rel: (x as any).rel, isDir: !!(x as any).isDir }); // ชื่อจากเซิร์ฟเวอร์: ต้องอยู่ในโปรเจกต์
      }
    }
    return out;
  };

  void vscode.commands.executeCommand('setContext', 'teamSftp.active', true); // ให้เมนูคลิกขวาโผล่เฉพาะโปรเจกต์ที่มี sftp.json
  const tree = new RemoteTree(getApp);
  const watcher = new Watcher(() => app, relOf, uriOf);

  context.subscriptions.push(
    status,
    watcher,
    tree,
    vscode.window.registerTreeDataProvider('teamSftp.remote', tree),

    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc.uri.toString() === cfgUri.toString()) return reset();
      const rel = relOf(doc.uri);
      if (!rel) return;
      void run(a => (a.cfg.uploadOnSave && !a.ignored(rel) ? serial(rel, () => uploadFlow(a, rel, doc.uri, false)) : Promise.resolve()));
    }),

    vscode.commands.registerCommand('teamSftp.config', async () => {
      try { await vscode.workspace.fs.stat(cfgUri); } catch { await vscode.workspace.fs.writeFile(cfgUri, Buffer.from(TEMPLATE)); }
      await vscode.window.showTextDocument(cfgUri);
    }),

    vscode.commands.registerCommand('teamSftp.upload', async (arg?: unknown, all?: unknown) => {
      if (arg) return run(async a => {
        const rels: string[] = [];
        for (const t of await targetsOf(arg, all)) {
          if (!t.isDir) { if (a.ignored(t.rel)) throw new Error(ignoredMessage(t.rel)); rels.push(t.rel); }
          else rels.push(...(await walkLocal(root, a.ignored, t.rel))); // walkLocal ข้ามไฟล์ใน ignore ให้แล้ว
        }
        await uploadMany(a, [...new Set(rels)], uriOf);
        tree.refresh();
      });
      const cur = activeRel();
      if (!cur) return;
      const [rel, doc] = cur;
      await run(async a => {
        if (a.ignored(rel)) throw new Error(ignoredMessage(rel));
        // upload on save จะอัปโหลดให้เอง ถ้าเรียกซ้ำตรงนี้จะได้ conflict prompt สองรอบ
        const hookUploads = a.cfg.uploadOnSave && !a.pending.has(rel);
        if (doc.isDirty && (await doc.save()) && hookUploads) return;
        await serial(rel, () => uploadFlow(a, rel, doc.uri, true));
      });
    }),

    vscode.commands.registerCommand('teamSftp.download', async (arg?: unknown, all?: unknown) => {
      if (arg) return run(async a => {
        for (const t of await targetsOf(arg, all)) {
          if (t.isDir) await downloadFolder(a, uriOf, t.rel);
          else if (a.ignored(t.rel)) throw new Error(ignoredMessage(t.rel));
          else await serial(t.rel, () => downloadFlow(a, t.rel, uriOf(t.rel)));
        }
        tree.refresh();
      });
      const cur = activeRel();
      if (cur) await run(async a => {
        if (a.ignored(cur[0])) throw new Error(ignoredMessage(cur[0]));
        await serial(cur[0], () => downloadFlow(a, cur[0], cur[1].uri));
      });
    }),

    vscode.commands.registerCommand('teamSftp.resolve', () =>
      run(async a => {
        const rels = [...new Set([...a.pending, ...a.unsent])];
        if (!rels.length) return vscode.window.showInformationMessage('ไม่มีไฟล์ที่ค้าง conflict หรือค้างอัปโหลด');
        const failed: string[] = [];
        for (const rel of rels) {
          try {
            await serial(rel, () => uploadFlow(a, rel, uriOf(rel), true));
          } catch (e: any) {
            if (e?.code === 'FileNotFound') { a.pending.delete(rel); a.unsent.delete(rel); a.refreshStatus(); continue; } // ไฟล์ถูกลบในเครื่องแล้ว
            failed.push(`${rel}: ${e?.message ?? e}`); // ไฟล์เดียวพังไม่หยุดไฟล์อื่น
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
        if (saved) saved.files = saved.files.filter(rel => !a.ignored(rel)); // ignore อาจเพิ่มหลังเก็บรายการ
        const reload = { label: '$(refresh) โหลดรายการไฟล์ใหม่', description: '', alwaysShow: true };
        const item = (rel: string) => ({ label: path.posix.basename(rel), description: rel });
        const qp = vscode.window.createQuickPick<vscode.QuickPickItem>();
        qp.matchOnDescription = true;
        qp.placeholder = 'ค้นหาชื่อไฟล์บนเซิร์ฟเวอร์';
        let closed = false;
        qp.onDidHide(() => { closed = true; qp.dispose(); });
        qp.onDidAccept(() => {
          const pick = qp.selectedItems[0];
          if (pick === reload) { void context.workspaceState.update(key, undefined); qp.hide(); void vscode.commands.executeCommand('teamSftp.search'); return; }
          if (pick?.description) { qp.hide(); void vscode.commands.executeCommand('teamSftp.openRemote', pick.description); }
        });
        if (saved) {
          qp.items = [reload, ...saved.files.map(item)];
          qp.title = `${saved.files.length} ไฟล์ · อ่านเมื่อ ${new Date(saved.at).toLocaleString()} (ไฟล์ใหม่ไม่ขึ้น? เลือก โหลดรายการไฟล์ใหม่)`;
          qp.show();
          return;
        }
        // ยังไม่มีรายการ: เปิดช่องค้นหาทันทีแล้วทยอยใส่ไฟล์ทีละโฟลเดอร์ (โฟลเดอร์ตื้นก่อน) ค้นได้ระหว่างรอ
        qp.busy = true;
        qp.show();
        const files: string[] = [];
        const queue = [''];
        let shownAt = 0;
        try {
          while (queue.length && !closed) {
            const dir = queue.shift()!;
            qp.title = `กำลังอ่าน /${dir} · พบ ${files.length} ไฟล์ · เหลือ ${queue.length} โฟลเดอร์ (ช้าที่ไหน ใส่ใน ignore ได้)`;
            for (const e of await a.ctx.remote.list(dir)) {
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
        qp.title = `${files.length} ไฟล์`;
      }),
    ),

    vscode.commands.registerCommand('teamSftp.openRemote', (rel: string) =>
      run(async a => {
        const uri = uriOf(rel);
        // rel มาจาก tree แต่คำสั่งนี้เรียกจากที่อื่นได้ ต้องอยู่ในโปรเจกต์และไม่ถูก ignore
        if (relOf(uri) !== rel || a.ignored(rel)) throw new Error(`เปิด ${rel} ไม่ได้`);
        // คลิก = ดาวน์โหลด + สร้าง base เสมอ downloadFlow เตือนเองถ้าในเครื่องมีงานที่ยังไม่ได้อัปโหลด
        await serial(rel, () => downloadFlow(a, rel, uri));
        await vscode.window.showTextDocument(uri);
      }),
    ),

    vscode.commands.registerCommand('teamSftp.forgetHostKey', async () => {
      for (const k of context.globalState.keys()) if (k.startsWith('teamSftp.hostkey:')) await context.globalState.update(k, undefined);
      reset();
      vscode.window.showInformationMessage('ลืม host key แล้ว จะจำใหม่ตอนเชื่อมต่อครั้งถัดไป');
    }),

    { dispose: reset },
  );
}

export function deactivate() {}

async function createApp(context: vscode.ExtensionContext, root: string, cfgUri: vscode.Uri, status: vscode.StatusBarItem): Promise<App> {
  const cfg = parseConfig(Buffer.from(await vscode.workspace.fs.readFile(cfgUri)).toString('utf8'));
  const secretKey = `teamSftp:${cfg.username}@${cfg.host}:${cfg.port}`;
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
    const trust = trustOnFirstUse(context, `teamSftp.hostkey:ftps:${cfg.host}:${cfg.port}`);
    remote = new FtpRemote({ host: cfg.host, port: cfg.port, username: cfg.username, password: await password(), secure: cfg.secure, certVerifier: trust }, cfg.remotePath);
    if (!cfg.secure && !warnedPlainFtp) {
      warnedPlainFtp = true;
      vscode.window.showWarningMessage(`Team SFTP: ${PLAIN_FTP_WARNING} ถ้าเซิร์ฟเวอร์รองรับ ให้ตั้ง "secure": true ใน sftp.json`);
    }
  } else {
    const trust = trustOnFirstUse(context, `teamSftp.hostkey:${cfg.host}:${cfg.port}`);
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
    ignored: makeIgnore(cfg.ignore),
    ctx: { remote, bases: new BaseStore(path.join(storageDir, 'bases', sha1(Buffer.from(`${cfg.host}:${cfg.port}:${cfg.remotePath}`)))), user },
    refreshStatus() {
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
        ...(c ? ['ถูกแก้บนเซิร์ฟเวอร์:', ...a.changed] : []),
      ];
      status.tooltip = lines.length ? lines.join('\n') : `${cfg.username}@${cfg.host} (${user})`;
      status.show();
    },
  };
  remote.onOffline = v => { offline = v; a.refreshStatus(); };
  a.refreshStatus();
  return a;
}

/** TOFU: จำ fingerprint ครั้งแรก ครั้งต่อไปต้องตรง (host key ของ SSH และใบรับรองของ FTPS ใช้ร่วมกัน) */
function trustOnFirstUse(context: vscode.ExtensionContext, id: string): (fingerprint: string) => boolean {
  let known = context.globalState.get<string>(id);
  return fp => {
    if (!known) { known = fp; void context.globalState.update(id, fp); }
    return fp === known;
  };
}

async function gitUser(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('git', ['config', 'user.name'], { cwd });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** รันทีละไฟล์ใน pool โดยไม่ให้ไฟล์เดียวที่พังหยุดไฟล์อื่น คืนรายการที่พังไว้สรุปตอนท้าย */
async function poolEach(items: string[], tick: () => void, fn: (rel: string) => Promise<void>): Promise<string[]> {
  const failed: string[] = [];
  await pool(items, 4, async rel => {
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
  vscode.window.showWarningMessage(`Team SFTP: ข้าม/ไม่สำเร็จ ${failed.length} ไฟล์`, { modal: true, detail: failed.slice(0, 20).join('\n') });
}

/** อัปโหลดหลายไฟล์ผ่าน tryUpload (ตรวจ conflict) ไฟล์ที่ชนส่งให้ conflict() ไว้ถามทีละไฟล์ทีหลัง */
function uploadPool(a: App, rels: string[], tick: () => void, conflict: (rel: string) => void) {
  return poolEach(rels, tick, async rel => {
    // อ่านไฟล์ในคิวของไฟล์นั้น: งาน save ที่รออยู่ก่อนอาจเปลี่ยนไฟล์ไปแล้ว
    const r = await serial(rel, async () => {
      const local = await readFile(path.join(a.root, rel));
      return !isBinary(local) && hasMarkers(local.toString('utf8')) ? undefined : tryUpload(a.ctx, rel, local);
    });
    if (r?.kind !== 'uploaded') return conflict(rel);
    uploaded(a, rel);
  });
}

/** Upload จากเมนูคลิกขวา: อัปโหลดทั้งหมดที่ไม่ชน แล้วค่อยถามไฟล์ที่ชนทีละไฟล์ */
async function uploadMany(a: App, rels: string[], uriOf: UriOf) {
  if (!rels.length) return vscode.window.showInformationMessage('ไม่มีไฟล์ให้อัปโหลด (ไฟล์ในโฟลเดอร์อยู่ใน ignore หมด)');
  const conflicts: string[] = [];
  const failed = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Team SFTP: กำลังอัปโหลด' }, p => {
    let done = 0;
    return uploadPool(a, rels, () => p.report({ message: `${++done}/${rels.length}` }), rel => {
      conflicts.push(rel);
      a.pending.add(rel);
      a.refreshStatus();
    });
  });
  a.refreshStatus();
  vscode.window.setStatusBarMessage(`Team SFTP: อัปโหลด ${rels.length - conflicts.length - failed.length}/${rels.length} ไฟล์`, 5000);
  reportFailed(failed);
  for (const rel of conflicts) await serial(rel, () => uploadFlow(a, rel, uriOf(rel), true));
}

async function syncFolder(a: App, uriOf: UriOf) {
  const progress = { location: vscode.ProgressLocation.Notification };
  const plan = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังเทียบไฟล์…' }, () => buildPlan(a.ctx, a.root, a.ignored));
  const work = plan.upload.length + plan.download.length + plan.conflict.length;
  if (!work) return vscode.window.showInformationMessage('ไฟล์ตรงกับเซิร์ฟเวอร์หมดแล้ว');
  const summary = `อัปโหลด ${plan.upload.length} · ดาวน์โหลด ${plan.download.length} · conflict ${plan.conflict.length}`;
  const detail = plan.deleted.length ? `ถูกลบฝั่งเดียว ${plan.deleted.length} ไฟล์ (ข้าม ไม่ลบให้):\n${plan.deleted.slice(0, 20).join('\n')}` : undefined;
  if ((await vscode.window.showInformationMessage(summary, { modal: true, detail }, 'เริ่ม sync')) !== 'เริ่ม sync') return;

  const conflicts: string[] = [];
  const conflict = (rel: string) => {
    conflicts.push(rel);
    a.pending.add(rel); // ถ้าเลิกกลางทางยังเห็นใน status bar (pending อยู่ในหน่วยความจำ ปิด VS Code แล้วหาย)
    a.refreshStatus();
  };
  const failed = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลัง sync' }, async p => {
    let done = 0;
    const tick = () => p.report({ message: `${++done}/${work}` });
    const up = await uploadPool(a, [...plan.upload, ...plan.conflict], tick, conflict);
    const down = await poolEach(plan.download, tick, rel =>
      serial(rel, async () => {
        const uri = uriOf(rel);
        const remote = await fetchRemote(a.ctx, rel);
        // ตรวจใหม่ตอนจะเขียน: ไฟล์ในเครื่องอาจถูกแก้หลังเทียบไฟล์
        const local = await readLocal(uri);
        if (local && sha1(local) !== (await a.ctx.bases.get(rel))?.hash) return conflict(rel);
        await writeLocal(a, rel, uri, remote.data, remote); // editor ที่ยังไม่ save → DirtyError → เข้ารายการข้าม
      }),
    );
    return [...up, ...down];
  });
  a.refreshStatus();
  reportFailed(failed);
  for (const rel of conflicts) await serial(rel, () => uploadFlow(a, rel, uriOf(rel), true)); // ที่ไม่ได้จัดการยังค้างใน pending
}

async function downloadFolder(a: App, uriOf: UriOf, dir = '') {
  const progress = { location: vscode.ProgressLocation.Notification };
  const all = [...(await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังอ่านรายการไฟล์…' }, () => walkRemote(a.ctx.remote, a.ignored, dir))).keys()];
  const skipped = new Set(all.filter(rel => a.pending.has(rel) || isDirty(uriOf(rel))));
  const files = all.filter(rel => !skipped.has(rel));
  const skipNote = skipped.size ? `\n\nข้าม ${skipped.size} ไฟล์ที่ยังไม่ได้ save หรือค้าง conflict:\n${[...skipped].slice(0, 20).join('\n')}` : '';
  const ok = await vscode.window.showWarningMessage(
    `ดาวน์โหลด ${files.length} ไฟล์${dir ? ` ใน ${dir}` : ''} จากเซิร์ฟเวอร์?`,
    { modal: true, detail: `ไฟล์ในเครื่องที่ชื่อซ้ำจะถูกเขียนทับด้วยของบนเซิร์ฟเวอร์ ดาวน์โหลดแล้วจะได้ base ของทุกไฟล์${skipNote}` },
    'ดาวน์โหลด',
  );
  if (ok !== 'ดาวน์โหลด') return;
  const failed = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังดาวน์โหลด' }, async p => {
    let done = 0;
    return poolEach(files, () => p.report({ message: `${++done}/${files.length}` }), rel =>
      serial(rel, async () => {
        const remote = await fetchRemote(a.ctx, rel);
        await writeLocal(a, rel, uriOf(rel), remote.data, remote);
      }),
    );
  });
  a.refreshStatus();
  reportFailed(failed);
}
