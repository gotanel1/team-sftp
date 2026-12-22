const vscode = require('vscode');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

exports.run = async () => {
  // ssh2-sftp-client เป็น ESM: import() ใช้ได้ทุกเวอร์ชันของ Node ใน extension host
  const { default: SftpClient } = await import('ssh2-sftp-client');
  // รอ activate เสร็จก่อน ไม่งั้น save อาจเกิดก่อน extension ลงทะเบียน onDidSave
  await vscode.extensions.getExtension('gotanel1.team-sftp').activate();
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const name = `smoke-${Date.now()}.txt`;
  const file = path.join(folder, name);
  fs.writeFileSync(file, 'hello');
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  await editor.edit(e => e.insert(new vscode.Position(0, 5), ' world'));
  await doc.save();

  const c = new SftpClient();
  await c.connect({ host: '127.0.0.1', port: 2222, username: 'tester', privateKey: fs.readFileSync(path.join(__dirname, '.key', 'id')) });
  try {
    const remote = `/upload/smoke/${name}`;
    for (let i = 0; i < 50 && !(await c.exists(remote)); i++) await new Promise(r => setTimeout(r, 200));
    assert.strictEqual((await c.get(remote)).toString(), 'hello world');
    console.log(`smoke: uploaded ${remote} on save`);
    // คลิกขวา Upload ที่โฟลเดอร์: ส่ง Uri ของโฟลเดอร์มาเหมือน Explorer
    const dir = path.join(folder, `smoke-dir-${Date.now()}`);
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
    fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'B');
    try {
      await vscode.commands.executeCommand('teamSftp.upload', vscode.Uri.file(dir));
      const rdir = `/upload/smoke/${path.basename(dir)}`;
      assert.strictEqual((await c.get(`${rdir}/a.txt`)).toString(), 'A');
      assert.strictEqual((await c.get(`${rdir}/sub/b.txt`)).toString(), 'B');
      console.log(`smoke: uploaded folder ${rdir} from the context menu command`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await thaiDiff(c, folder);
  } finally {
    await c.end();
    fs.rmSync(file, { force: true });
  }
  const { FtpRemote } = await import(pathToFileURL(path.join(__dirname, '../../.vscode-test/ftpRemote.mjs')).href);
  await require('./ftps').run(FtpRemote);
};

/** diff ของไฟล์ TIS-620: อ่านเป็นไทยได้ทั้งสองฝั่ง ทั้งตอนไม่ได้ตั้ง encoding และตอนเปิดไฟล์ด้วย windows874 */
async function thaiDiff(c, folder) {
  const tis = s => Buffer.from([...s].map(ch => (ch >= '\u0e00' ? ch.charCodeAt(0) - 0xe00 + 0xa0 : ch.charCodeAt(0))));
  const file = path.join(folder, `smoke-tis-${Date.now()}.txt`);
  const uri = vscode.Uri.file(file);
  fs.writeFileSync(file, tis('หัวข้อ ของเรา'));
  await c.put(tis('หัวข้อ ของเขา'), `/upload/smoke/${path.basename(file)}`);
  try {
    for (const encoding of [undefined, 'windows874']) {
      if (encoding) await vscode.workspace.openTextDocument(uri, { encoding });
      await vscode.commands.executeCommand('teamSftp.diffWithRemote', uri);
      const { original, modified } = vscode.window.tabGroups.activeTabGroup.activeTab.input;
      assert.strictEqual((await vscode.workspace.openTextDocument(original)).getText(), 'หัวข้อ ของเขา');
      assert.strictEqual((await vscode.workspace.openTextDocument(modified)).getText(), 'หัวข้อ ของเรา');
      assert.strictEqual(modified.scheme, encoding ? 'file' : 'team-sftp-diff');
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
    console.log('smoke: TIS-620 diff is readable on both sides');
  } finally {
    fs.rmSync(file, { force: true });
  }
}
