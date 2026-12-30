import * as vscode from 'vscode';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createAgent, utils } from 'ssh2';
import type { Config } from './config';
import type { ConnectOptions } from './remote';

/** ผู้ใช้กดยกเลิก: ห้าม retry ไม่งั้นหน้าต่างเดิมจะเด้งซ้ำ */
export const cancelled = (message: string) => Object.assign(new Error(message), { retry: false });

const expandHome = (p: string) => p.replace(/^~(?=$|[\\/])/, os.homedir());
const keyPathOf = (root: string, cfg: Config) => cfg.privateKeyPath && path.resolve(root, expandHome(cfg.privateKeyPath));
const passphraseKeyOf = (keyPath: string) => `teamSftp:passphrase:${keyPath}`;

/** วิธีล็อกอิน SFTP ตาม config: key (ถาม passphrase ถ้ามี), ssh-agent หรือรหัสผ่าน */
export async function sshLogin(
  context: vscode.ExtensionContext,
  root: string,
  cfg: Config,
  password: () => Promise<string>,
): Promise<Pick<ConnectOptions, 'privateKey' | 'passphrase' | 'agent' | 'password'>> {
  const keyPath = keyPathOf(root, cfg);
  if (!keyPath && !cfg.agent) return { password: await password() };
  return {
    ...(keyPath ? await loadKey(context, keyPath) : {}),
    ...(cfg.agent ? { agent: await findAgent(cfg.agent) } : {}),
  };
}

async function loadKey(context: vscode.ExtensionContext, keyPath: string) {
  const privateKey = await readFile(keyPath);
  const secret = passphraseKeyOf(keyPath);
  let passphrase = await context.secrets.get(secret);
  for (let typed = false; ; typed = true) {
    const parsed = utils.parseKey(privateKey, passphrase);
    if (!(parsed instanceof Error)) {
      if (typed) await context.secrets.store(secret, passphrase!); // เก็บเฉพาะตัวที่เปิด key ได้จริง
      return { privateKey, passphrase };
    }
    if (!/passphrase/i.test(parsed.message)) throw new Error(`อ่าน private key ${keyPath} ไม่ได้: ${parsed.message}`);
    passphrase = await vscode.window.showInputBox({
      prompt: `${typed ? 'passphrase ไม่ถูกต้อง ลองใหม่: ' : ''}passphrase ของ ${keyPath}`,
      password: true,
      ignoreFocusOut: true,
    });
    if (!passphrase) throw cancelled('ยกเลิกการใส่ passphrase');
  }
}

async function findAgent(agent: true | string): Promise<string> {
  const sock = agent !== true ? expandHome(agent)
    : process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '');
  if (!sock) throw new Error('ไม่พบ ssh-agent (ไม่มี SSH_AUTH_SOCK) ให้เปิด ssh-agent หรือใส่ path ใน "agent"');
  const keys = await new Promise<unknown[]>((resolve, reject) => {
    createAgent(sock).getIdentities((e, k) => (e ? reject(e) : resolve(k ?? [])));
  }).catch(e => { throw new Error(`ต่อ ssh-agent ที่ ${sock} ไม่ได้ ตรวจว่าเปิดอยู่ (${e?.message ?? e})`); });
  if (!keys.length) throw new Error('ssh-agent ยังไม่มี key ให้เพิ่มด้วย ssh-add ก่อน');
  return sock;
}

/** คำถามจากเซิร์ฟเวอร์ตอนล็อกอิน เช่น รหัส 2FA (ไม่เก็บคำตอบ) */
export const askServerPrompt = (cfg: Config) => async (text: string, hidden: boolean): Promise<string> => {
  const answer = await vscode.window.showInputBox({ title: `${cfg.username}@${cfg.host}`, prompt: `เซิร์ฟเวอร์ถาม: ${text}`, password: hidden, ignoreFocusOut: true });
  if (answer === undefined) throw cancelled('ยกเลิกการเข้าสู่ระบบ');
  return answer;
};

export async function forgetPassphrase(context: vscode.ExtensionContext, root: string, cfg: Config): Promise<void> {
  const keyPath = keyPathOf(root, cfg);
  if (keyPath) await context.secrets.delete(passphraseKeyOf(keyPath));
}

/** แบบเดียวกับที่ ssh และ ssh-keygen -lf แสดง: "ssh-ed25519 SHA256:..." */
export function hostKeyText(key: Buffer): string {
  const type = key.subarray(4, 4 + key.readUInt32BE(0)).toString('latin1');
  return `${type} SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * TOFU: ครั้งแรกให้ผู้ใช้ยืนยัน fingerprint แล้วจำไว้ ครั้งต่อไปต้องตรง (host key ของ SSH และใบรับรองของ FTPS ใช้ร่วมกัน)
 * shown = ข้อความที่ให้ผู้ใช้เทียบ (ค่าที่เก็บเป็นรูปแบบเดิมตั้งแต่รุ่นแรก)
 */
export function trustOnFirstUse(context: vscode.ExtensionContext, id: string, server: string) {
  let known = context.globalState.get<string>(id);
  let asking: Promise<void> | undefined;
  return async (fp: string | undefined, shown = fp): Promise<boolean> => {
    if (!fp) return false;
    if (!known) {
      // สายหลุดแล้วต่อใหม่ระหว่างที่หน้าต่างยังเปิดอยู่: รอคำตอบเดิม ไม่เปิดซ้อน
      asking ??= confirmServer(context, server, shown!).then(async ok => {
        if (!ok) return;
        known = fp;
        await context.globalState.update(id, fp);
      }).finally(() => { asking = undefined; });
      await asking;
      if (!known) throw cancelled(`ยังไม่ได้เชื่อมต่อ ${server} เพราะยังไม่ได้ยืนยัน fingerprint`);
    }
    return fp === known;
  };
}

async function confirmServer(context: vscode.ExtensionContext, server: string, fingerprint: string): Promise<boolean> {
  if (context.extensionMode === vscode.ExtensionMode.Test) return true; // VS Code ไม่แสดง dialog ตอนรัน extension test (test/smoke)
  const yes = 'เชื่อถือและเชื่อมต่อ';
  const pick = await vscode.window.showWarningMessage(`เชื่อมต่อ ${server} ครั้งแรก ใช่เซิร์ฟเวอร์ของคุณหรือไม่?`, {
    modal: true,
    detail: `Fingerprint:\n${fingerprint}\n\nเทียบกับค่าที่ผู้ดูแลเซิร์ฟเวอร์หรือโฮสต์ให้มา ถ้าไม่ตรงอาจมีคนดักข้อมูลอยู่ ให้กดยกเลิก\nยืนยันแล้วจะจำไว้ และเตือนเฉพาะเมื่อค่านี้เปลี่ยน`,
  }, yes);
  return pick === yes;
}
