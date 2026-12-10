export interface Config {
  protocol: 'sftp' | 'ftp';
  secure: boolean; // ใช้กับ ftp เท่านั้น: true = FTPS (AUTH TLS), false = FTP ไม่เข้ารหัส
  host: string;
  port: number;
  username: string;
  privateKeyPath?: string;
  remotePath: string;
  uploadOnSave: boolean;
  ignore: string[];
  user?: string;
}

const ALWAYS_IGNORE = ['.vscode', '.git']; // .sftp-meta กับ *.sftp-tmp makeIgnore ใส่ให้เสมอ

// shortcut: ใช้ JSON.parse ไม่รองรับ comment ใน sftp.json ถ้าทีมต้องการค่อยเปลี่ยนเป็น jsonc-parser
export function parseConfig(text: string): Config {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`sftp.json ไม่ใช่ JSON ที่ถูกต้อง: ${(e as Error).message}`);
  }
  for (const k of ['host', 'username', 'remotePath']) {
    if (typeof raw?.[k] !== 'string' || !raw[k]) throw new Error(`sftp.json ต้องมี "${k}"`);
  }
  if ('password' in raw) throw new Error('อย่าใส่ "password" ใน sftp.json ให้ใช้ privateKeyPath หรือเว้นไว้ แล้วระบบจะถามรหัสผ่านและเก็บใน SecretStorage ให้');
  const bad = (k: string, what: string) => { throw new Error(`sftp.json: "${k}" ต้องเป็น ${what}`); };
  const protocol = raw.protocol ?? 'sftp';
  if (protocol !== 'sftp' && protocol !== 'ftp') bad('protocol', '"sftp" หรือ "ftp"');
  if (raw.secure !== undefined && typeof raw.secure !== 'boolean') bad('secure', 'true หรือ false');
  if (protocol === 'ftp' && raw.privateKeyPath !== undefined) throw new Error('sftp.json: FTP ใช้ "privateKeyPath" ไม่ได้ ให้ลบออก แล้วระบบจะถามรหัสผ่านและเก็บใน SecretStorage ให้');
  if (raw.ignore !== undefined && !(Array.isArray(raw.ignore) && raw.ignore.every((x: unknown) => typeof x === 'string'))) bad('ignore', 'array ของ string');
  if (raw.port !== undefined && !(Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535)) bad('port', 'จำนวนเต็ม 1-65535');
  if (raw.uploadOnSave !== undefined && typeof raw.uploadOnSave !== 'boolean') bad('uploadOnSave', 'true หรือ false');
  for (const k of ['privateKeyPath', 'user']) if (raw[k] !== undefined && typeof raw[k] !== 'string') bad(k, 'string');
  return {
    protocol,
    secure: raw.secure ?? true,
    host: raw.host,
    port: raw.port ?? (protocol === 'ftp' ? 21 : 22),
    username: raw.username,
    privateKeyPath: raw.privateKeyPath,
    remotePath: raw.remotePath.replace(/\/+$/, '') || '/',
    uploadOnSave: raw.uploadOnSave ?? true,
    ignore: [...new Set([...ALWAYS_IGNORE, ...(raw.ignore ?? [])])],
    user: raw.user,
  };
}
