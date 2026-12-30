export interface Config {
  protocol: 'sftp' | 'ftp';
  secure: boolean; // ใช้กับ ftp เท่านั้น: true = FTPS (AUTH TLS), false = FTP ไม่เข้ารหัส
  host: string;
  port: number;
  username: string;
  privateKeyPath?: string;
  agent?: true | string; // true = ssh-agent ของระบบ, string = path ของ socket/pipe หรือ "pageant"
  remotePath: string;
  uploadOnSave: boolean;
  ignore: string[];
  user?: string;
  profile?: string;
  confirmUpload?: boolean;
  danger?: boolean;
}

export interface ParsedConfigFile {
  profileNames: string[];
  defaultProfile?: string;
  resolve(profileName?: string): Config;
}

export const CONFIG_FILE = 'team-sftp.json';
export const CONFIG_REL = `.vscode/${CONFIG_FILE}`;

const ALWAYS_IGNORE = ['.vscode', '.git']; // .sftp-meta กับ *.sftp-tmp makeIgnore ใส่ให้เสมอ
const PROD_PROFILE_RE = /(?:^|[-_.\s])prod(?:uction)?(?:$|[-_.\s])/i;

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isJsonWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/**
 * ลบ comment แบบ JSONC (`//`, `/* ... *\/`) และ trailing comma หน้า `}` / `]`
 * โดยไม่แตะต้องเนื้อหาใน string literal (เช่น URL `"https://..."`, `\"`, `\\`)
 */
export function stripJsonComments(text: string): string {
  const src = text.startsWith('\uFEFF') ? text.slice(1) : text;

  // รอบที่ 1: ลบ // และ /* ... */ โดยคง string literal และ newline ไว้ครบ
  let noComments = '';
  let inString = false;
  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    if (inString) {
      if (ch === '\\' && i + 1 < src.length) {
        noComments += ch + src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) {
        // comment ไม่ปิด: ปล่อยให้ JSON.parse ฟ้อง syntax error
        noComments += ch;
        i++;
        continue;
      }
      let hasNewline = false;
      for (let k = i + 2; k < end; k++) {
        if (src[k] === '\r' || src[k] === '\n') {
          noComments += src[k];
          hasNewline = true;
        }
      }
      if (!hasNewline) noComments += ' ';
      i = end + 2;
      continue;
    }
    noComments += ch;
    i++;
  }

  // รอบที่ 2: ลบ trailing comma หน้า `}` หรือ `]` นอก string literal
  let out = '';
  inString = false;
  let prevToken = '';
  for (let i = 0; i < noComments.length; ) {
    const ch = noComments[i];
    if (inString) {
      if (ch === '\\' && i + 1 < noComments.length) {
        out += ch + noComments[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        prevToken = '"';
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === ',' && prevToken !== '' && prevToken !== '{' && prevToken !== '[' && prevToken !== ',') {
      let j = i + 1;
      while (j < noComments.length && isJsonWs(noComments[j])) j++;
      if (noComments[j] === '}' || noComments[j] === ']') {
        i++;
        continue;
      }
    }
    out += ch;
    if (!isJsonWs(ch)) prevToken = ch;
    i++;
  }
  return out;
}

function validateFields(obj: Record<string, any>, profileName?: string): void {
  for (const k of ['password', 'passphrase']) {
    if (!(k in obj)) continue;
    const where = profileName ? `โปรไฟล์ "${profileName}" ของ ${CONFIG_FILE}` : CONFIG_FILE;
    throw new Error(`อย่าใส่ "${k}" ใน ${where} ให้ใช้ privateKeyPath หรือเว้นไว้ แล้วระบบจะถามรหัสผ่านและเก็บใน SecretStorage ให้`);
  }
  const prefix = profileName ? `${CONFIG_FILE}: โปรไฟล์ "${profileName}"` : `${CONFIG_FILE}:`;
  const bad = (k: string, what: string) => {
    throw new Error(`${prefix} "${k}" ต้องเป็น ${what}`);
  };
  if (obj.protocol !== undefined && obj.protocol !== 'sftp' && obj.protocol !== 'ftp') bad('protocol', '"sftp" หรือ "ftp"');
  if (obj.secure !== undefined && typeof obj.secure !== 'boolean') bad('secure', 'true หรือ false');
  if (obj.ignore !== undefined && !(Array.isArray(obj.ignore) && obj.ignore.every((x: unknown) => typeof x === 'string'))) {
    bad('ignore', 'array ของ string');
  }
  if (obj.port !== undefined && !(Number.isInteger(obj.port) && obj.port >= 1 && obj.port <= 65535)) {
    bad('port', 'จำนวนเต็ม 1-65535');
  }
  if (obj.uploadOnSave !== undefined && typeof obj.uploadOnSave !== 'boolean') bad('uploadOnSave', 'true หรือ false');
  if (obj.confirmUpload !== undefined && typeof obj.confirmUpload !== 'boolean') bad('confirmUpload', 'true หรือ false');
  if (obj.danger !== undefined && typeof obj.danger !== 'boolean') bad('danger', 'true หรือ false');
  if (obj.agent !== undefined && typeof obj.agent !== 'boolean' && !(typeof obj.agent === 'string' && obj.agent)) bad('agent', 'true, false หรือ path ของ ssh-agent');
  for (const k of ['privateKeyPath', 'user']) {
    if (obj[k] !== undefined && typeof obj[k] !== 'string') bad(k, 'string');
  }
}

function resolveConfig(root: Record<string, any>, prof?: Record<string, any>, profileName?: string): Config {
  const host = prof?.host ?? root.host;
  const username = prof?.username ?? root.username;
  const remotePathRaw = prof?.remotePath ?? root.remotePath;
  const required: Record<string, unknown> = { host, username, remotePath: remotePathRaw };
  for (const k of ['host', 'username', 'remotePath'] as const) {
    if (typeof required[k] !== 'string' || !required[k]) {
      const where = profileName ? `${CONFIG_FILE} (โปรไฟล์ "${profileName}")` : CONFIG_FILE;
      throw new Error(`${where} ต้องมี "${k}"`);
    }
  }

  const rootProtocol: 'sftp' | 'ftp' = root.protocol ?? 'sftp';
  const protocol: 'sftp' | 'ftp' = prof?.protocol ?? rootProtocol;
  const privateKeyPath: string | undefined = prof?.privateKeyPath ?? root.privateKeyPath;
  const agent: true | string | undefined = (prof?.agent ?? root.agent) || undefined;
  if (protocol === 'ftp' && (privateKeyPath !== undefined || agent)) {
    throw new Error(`${CONFIG_FILE}: FTP ใช้ "${agent ? 'agent' : 'privateKeyPath'}" ไม่ได้ ให้ลบออก แล้วระบบจะถามรหัสผ่านและเก็บใน SecretStorage ให้`);
  }

  const defaultPort = protocol === 'ftp' ? 21 : 22;
  const protocolChanged = prof?.protocol !== undefined && prof.protocol !== rootProtocol;
  const port: number = prof?.port !== undefined
    ? prof.port
    : protocolChanged
      ? defaultPort
      : (root.port ?? defaultPort);

  const explicitDanger: boolean | undefined = prof?.danger ?? root.danger;
  const danger = explicitDanger ?? (profileName !== undefined && PROD_PROFILE_RE.test(profileName));

  return {
    protocol,
    secure: prof?.secure ?? root.secure ?? true,
    host,
    port,
    username,
    privateKeyPath,
    agent,
    remotePath: (remotePathRaw as string).replace(/\/+$/, '') || '/',
    uploadOnSave: prof?.uploadOnSave ?? root.uploadOnSave ?? true,
    ignore: [...new Set([...ALWAYS_IGNORE, ...(root.ignore ?? []), ...(prof?.ignore ?? [])])],
    user: prof?.user ?? root.user,
    profile: profileName,
    confirmUpload: prof?.confirmUpload ?? root.confirmUpload ?? false,
    danger,
  };
}

export function parseConfigFile(text: string): ParsedConfigFile {
  let raw: any;
  try {
    raw = JSON.parse(stripJsonComments(text));
  } catch (e) {
    throw new Error(`${CONFIG_FILE} ไม่ใช่ JSON ที่ถูกต้อง: ${(e as Error).message}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`${CONFIG_FILE} ต้องเป็น JSON object`);
  }

  validateFields(raw);

  if (raw.profiles === undefined) {
    if (raw.defaultProfile !== undefined) {
      throw new Error(`${CONFIG_FILE}: กำหนด "defaultProfile" แต่ไม่มี "profiles"`);
    }
    const single = resolveConfig(raw);
    return {
      profileNames: [],
      defaultProfile: undefined,
      resolve(profileName?: string): Config {
        if (profileName !== undefined) {
          throw new Error(`${CONFIG_FILE}: ไม่พบโปรไฟล์ "${profileName}" (ไม่ได้กำหนด "profiles")`);
        }
        return { ...single, ignore: [...single.ignore] };
      },
    };
  }

  if (!isPlainObject(raw.profiles) || Object.keys(raw.profiles).length === 0) {
    throw new Error(`${CONFIG_FILE}: "profiles" ต้องเป็น object ที่มีอย่างน้อย 1 โปรไฟล์`);
  }

  const profiles = raw.profiles as Record<string, any>;
  const profileNames = Object.keys(profiles);
  for (const name of profileNames) {
    const prof = profiles[name];
    if (!isPlainObject(prof)) {
      throw new Error(`${CONFIG_FILE}: โปรไฟล์ "${name}" ต้องเป็น object`);
    }
    validateFields(prof, name);
  }

  if (raw.defaultProfile !== undefined) {
    if (typeof raw.defaultProfile !== 'string' || !hasOwn(profiles, raw.defaultProfile)) {
      throw new Error(`${CONFIG_FILE}: "defaultProfile" ต้องตรงกับชื่อโปรไฟล์ที่มีอยู่ (${profileNames.join(', ')})`);
    }
  }
  const defaultProfile: string = raw.defaultProfile ?? profileNames[0];

  return {
    profileNames: [...profileNames],
    defaultProfile,
    resolve(profileName?: string): Config {
      const target = profileName ?? defaultProfile;
      if (!hasOwn(profiles, target)) {
        throw new Error(`${CONFIG_FILE}: ไม่พบโปรไฟล์ "${target}" (โปรไฟล์ที่มี: ${profileNames.join(', ')})`);
      }
      return resolveConfig(raw, profiles[target], target);
    },
  };
}

export function parseConfig(text: string, profileName?: string): Config {
  return parseConfigFile(text).resolve(profileName);
}
