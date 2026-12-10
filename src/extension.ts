import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { parseConfig } from './config';
import { sha1 } from './conflict';
import { hasMarkers, isBinary } from './merge';
import { ConnectOptions, Remote } from './remote';
import { BaseStore } from './baseStore';
import { download, tryUpload } from './transfer';
import { buildPlan, makeIgnore, pool, walkRemote } from './sync';
import { App, downloadFlow, serial, uploadFlow } from './ui';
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

export function activate(context: vscode.ExtensionContext) {
  const folder = vscode.workspace.workspaceFolders?.[0]; // shortcut: รองรับ workspace folder แรกเท่านั้น
  if (!folder) return;
  const root = folder.uri.fsPath;
  const cfgUri = vscode.Uri.joinPath(folder.uri, '.vscode', 'sftp.json');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'teamSftp.resolve';

  let app: App | undefined;
  let loading: Promise<App> | undefined;
  const getApp = (): Promise<App> =>
    app ? Promise.resolve(app) : (loading ??= createApp(context, root, cfgUri, status).then(
      a => (app = a),
      e => { loading = undefined; throw e; },
    ));
  const reset = () => { void app?.ctx.remote.end(); app = undefined; loading = undefined; };

  const relOf = (uri: vscode.Uri): string | undefined => {
    if (uri.scheme !== 'file') return;
    const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
    return !rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? undefined : rel;
  };
  const uriOf = (rel: string) => vscode.Uri.joinPath(folder.uri, rel);

  const run = (fn: (a: App) => Promise<unknown>) =>
    getApp().then(fn).catch(async (e: any) => {
      const msg = String(e?.message ?? e);
      if (/authentication/i.test(msg) && app) { await context.secrets.delete(app.secretKey); reset(); }
      if (/verification failed|Host denied/i.test(msg)) {
        vscode.window.showErrorMessage('Team SFTP: host key ของเซิร์ฟเวอร์เปลี่ยน อาจมีคนดักข้อมูลอยู่ ถ้าตั้งใจเปลี่ยนเซิร์ฟเวอร์ ให้รัน "Team SFTP: Forget Host Key"');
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

  const tree = new RemoteTree(getApp);
  const watcher = new Watcher(() => app, relOf, uriOf);

  context.subscriptions.push(
    status,
    watcher,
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

    vscode.commands.registerCommand('teamSftp.upload', async () => {
      const cur = activeRel();
      if (!cur) return;
      const [rel, doc] = cur;
      if (doc.isDirty) await doc.save();
      await run(a => serial(rel, () => uploadFlow(a, rel, doc.uri, true)));
    }),

    vscode.commands.registerCommand('teamSftp.download', async () => {
      const cur = activeRel();
      if (cur) await run(a => serial(cur[0], () => downloadFlow(a, cur[0], cur[1].uri)));
    }),

    vscode.commands.registerCommand('teamSftp.resolve', () =>
      run(async a => {
        if (!a.pending.size) return vscode.window.showInformationMessage('ไม่มีไฟล์ที่ค้าง conflict');
        for (const rel of [...a.pending]) await serial(rel, () => uploadFlow(a, rel, uriOf(rel), true));
      }),
    ),

    vscode.commands.registerCommand('teamSftp.syncFolder', () => run(a => syncFolder(a, uriOf))),
    vscode.commands.registerCommand('teamSftp.downloadFolder', () => run(downloadFolder)),
    vscode.commands.registerCommand('teamSftp.refresh', () => tree.refresh()),

    vscode.commands.registerCommand('teamSftp.openRemote', (rel: string) =>
      run(async a => {
        const uri = uriOf(rel);
        try { await vscode.workspace.fs.stat(uri); } catch {
          const data = await download(a.ctx, rel);
          await vscode.workspace.fs.writeFile(uri, data);
        }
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
  const hostKeyId = `teamSftp.hostkey:${cfg.host}:${cfg.port}`;
  let knownKey = context.globalState.get<string>(hostKeyId);
  const opts: ConnectOptions = {
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    // TOFU: จำ fingerprint ครั้งแรก ครั้งต่อไปต้องตรง
    hostVerifier: (key: Buffer) => {
      const fp = createHash('sha256').update(key).digest('base64');
      if (!knownKey) { knownKey = fp; void context.globalState.update(hostKeyId, fp); }
      return fp === knownKey;
    },
  };
  if (cfg.privateKeyPath) {
    opts.privateKey = await readFile(path.resolve(root, cfg.privateKeyPath.replace(/^~(?=$|[\\/])/, os.homedir())));
  } else {
    let pw = await context.secrets.get(secretKey);
    if (!pw) {
      pw = await vscode.window.showInputBox({ prompt: `รหัสผ่าน SFTP ของ ${cfg.username}@${cfg.host}`, password: true, ignoreFocusOut: true });
      if (!pw) throw new Error('ยกเลิกการใส่รหัสผ่าน');
      await context.secrets.store(secretKey, pw);
    }
    opts.password = pw;
  }

  const storageDir = (context.storageUri ?? context.globalStorageUri).fsPath;
  const remote = new Remote(opts, cfg.remotePath);
  const user = cfg.user ?? (await gitUser(root)) ?? os.userInfo().username;
  let offline = false;
  const a: App = {
    cfg,
    root,
    storageDir,
    secretKey,
    pending: new Set(),
    ignored: makeIgnore(cfg.ignore),
    ctx: { remote, bases: new BaseStore(path.join(storageDir, 'bases', sha1(Buffer.from(`${cfg.host}:${cfg.port}:${cfg.remotePath}`)))), user },
    refreshStatus() {
      const n = a.pending.size;
      status.text = offline ? '$(debug-disconnect) SFTP ออฟไลน์' : n ? `$(warning) SFTP conflict ${n}` : '$(cloud) SFTP';
      status.tooltip = n ? `กดเพื่อจัดการ:\n${[...a.pending].join('\n')}` : `${cfg.username}@${cfg.host} (${user})`;
      status.show();
    },
  };
  remote.onOffline = v => { offline = v; a.refreshStatus(); };
  a.refreshStatus();
  return a;
}

async function gitUser(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('git', ['config', 'user.name'], { cwd });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function syncFolder(a: App, uriOf: (rel: string) => vscode.Uri) {
  const progress = { location: vscode.ProgressLocation.Notification };
  const plan = await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังเทียบไฟล์…' }, () => buildPlan(a.ctx, a.root, a.ignored));
  const work = plan.upload.length + plan.download.length + plan.conflict.length;
  if (!work) return vscode.window.showInformationMessage('ไฟล์ตรงกับเซิร์ฟเวอร์หมดแล้ว');
  const summary = `อัปโหลด ${plan.upload.length} · ดาวน์โหลด ${plan.download.length} · conflict ${plan.conflict.length}`;
  const detail = plan.deleted.length ? `ถูกลบฝั่งเดียว ${plan.deleted.length} ไฟล์ (ข้าม ไม่ลบให้):\n${plan.deleted.slice(0, 20).join('\n')}` : undefined;
  if ((await vscode.window.showInformationMessage(summary, { modal: true, detail }, 'เริ่ม sync')) !== 'เริ่ม sync') return;

  const conflicts: string[] = [];
  await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลัง sync' }, async p => {
    let done = 0;
    const tick = () => p.report({ message: `${++done}/${work}` });
    await pool([...plan.upload, ...plan.conflict], 4, async rel => {
      const local = await readFile(path.join(a.root, rel));
      const r = !isBinary(local) && hasMarkers(local.toString('utf8')) ? undefined : await serial(rel, () => tryUpload(a.ctx, rel, local));
      if (r?.kind !== 'uploaded') conflicts.push(rel);
      tick();
    });
    await pool(plan.download, 4, async rel => {
      const data = await serial(rel, () => download(a.ctx, rel));
      const abs = path.join(a.root, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, data);
      tick();
    });
  });
  for (const rel of conflicts) await serial(rel, () => uploadFlow(a, rel, uriOf(rel), true));
}

async function downloadFolder(a: App) {
  const progress = { location: vscode.ProgressLocation.Notification };
  const files = [...(await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังอ่านรายการไฟล์…' }, () => walkRemote(a.ctx.remote, a.ignored))).keys()];
  const ok = await vscode.window.showWarningMessage(
    `ดาวน์โหลด ${files.length} ไฟล์จากเซิร์ฟเวอร์?`,
    { modal: true, detail: 'ไฟล์ในเครื่องที่ชื่อซ้ำจะถูกเขียนทับด้วยของบนเซิร์ฟเวอร์ ใช้ตอนเริ่มใช้งานครั้งแรกเพื่อสร้าง base' },
    'ดาวน์โหลด',
  );
  if (ok !== 'ดาวน์โหลด') return;
  await vscode.window.withProgress({ ...progress, title: 'Team SFTP: กำลังดาวน์โหลด' }, async p => {
    let done = 0;
    await pool(files, 4, async rel => {
      const data = await serial(rel, () => download(a.ctx, rel));
      const abs = path.join(a.root, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, data);
      a.pending.delete(rel);
      p.report({ message: `${++done}/${files.length}` });
    });
  });
  a.refreshStatus();
}
