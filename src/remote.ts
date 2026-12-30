import SftpClient from 'ssh2-sftp-client';
import { AsyncLocalStorage } from 'node:async_hooks';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import type { FileStat } from './conflict';

export interface ConnectOptions {
  host: string;
  port: number;
  username: string;
  privateKey?: Buffer;
  passphrase?: string;
  agent?: string;
  password?: string;
  /** false = host key ไม่ตรง ไม่ยอมต่อ, โยน error = ยกเลิกด้วย error นั้น */
  hostVerifier?: (key: Buffer) => boolean | Promise<boolean>;
  /** ให้ผู้ใช้ตอบสิ่งที่เซิร์ฟเวอร์ถามตอนล็อกอิน (เช่น รหัส 2FA) โยน error = ยกเลิก */
  prompt?: (text: string, hidden: boolean) => Promise<string>;
}

const TWO_FACTOR_MS = 60_000; // ตอบแล้วเซิร์ฟเวอร์อาจยังรอกดยืนยันในมือถือ
const isPasswordPrompt = (text: string) => /password/i.test(text) && !/one.?time|otp|token|new|verif/i.test(text);

export interface RemoteEntry { rel: string; isDir: boolean; stat: FileStat }
export interface ListOptions {
  /** false = ต้องการแค่ชื่อไฟล์/โฟลเดอร์ ไม่ต้องยิง SIZE/MDTM เพิ่มทีละไฟล์บน FTP ที่ไม่มี MLSD */
  needStat?: boolean;
}

/** สิ่งที่ส่วนอื่นใช้คุยกับเซิร์ฟเวอร์ มีสองตัว: Remote (SFTP) และ FtpRemote (FTP/FTPS) */
export interface RemoteFs {
  onOffline?: (offline: boolean) => void;
  /** ถ้าสั่งงานตอนนี้จะมีหน้าต่างถามผู้ใช้ (รหัส 2FA หรือ fingerprint ที่เพิ่งกดไม่ยืนยัน): งานเบื้องหลังห้ามเริ่มเอง */
  readonly asksUser?: boolean;
  stat(rel: string): Promise<FileStat | undefined>;
  /** ไฟล์ไม่มี → error ที่ readMeta รู้จัก (code 2/ENOENT ของ SFTP, 550 ของ FTP) */
  get(rel: string): Promise<Buffer>;
  /** อัปโหลดเป็น .sftp-tmp ก่อน เรียก beforeRename (โยน error เพื่อยกเลิก) แล้วค่อย rename ทับ คืน stat หลัง rename */
  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat>;
  writeFile(rel: string, data: Buffer): Promise<void>;
  delete(rel: string): Promise<void>;
  list(relDir: string, opts?: ListOptions): Promise<RemoteEntry[]>;
  end(): Promise<void>;
}

export const TMP_EXT = '.sftp-tmp';
const hex = () => randomBytes(4).toString('hex');
/**
 * ชื่อไฟล์ชั่วคราวในโฟลเดอร์เดียวกับไฟล์จริง (ย้ายข้ามโฟลเดอร์แล้วกลุ่ม/สิทธิ์ของไฟล์อาจเปลี่ยน)
 * ขึ้นต้น .ht: Apache ไม่เสิร์ฟ .ht* ตั้งแต่ค่าเริ่มต้น ไม่งั้น config.php ที่ค้างเป็น .sftp-tmp จะเปิดอ่านผ่านเว็บได้
 */
export const tmpPath = (dst: string, suffix = '') => posix.join(posix.dirname(dst), `.ht-${posix.basename(dst)}.${hex()}${suffix}${TMP_EXT}`);
const isDenied = (e: any) => [3, 'EACCES', 550, 553].includes(e?.code) || /permission denied/i.test(String(e?.message));

/** ส่งขึ้นเป็นไฟล์ชั่วคราว เซิร์ฟเวอร์ที่ห้ามเขียน .ht* → ใช้ชื่อธรรมดาแทน (onPath บอกชื่อที่กำลังใช้) */
export async function putTmp(dst: string, put: (tmp: string) => Promise<unknown>, onPath: (tmp: string) => void): Promise<void> {
  const send = (tmp: string) => { onPath(tmp); return put(tmp); };
  await send(tmpPath(dst)).catch(e => {
    if (!isDenied(e)) throw e;
    return send(`${dst}.${hex()}${TMP_EXT}`);
  });
}

/** ลบไฟล์ชั่วคราวที่ลบไม่ได้ตอนสายหลุด */
export async function removeLeftovers(leftovers: Set<string>, remove: (path: string) => Promise<unknown>): Promise<void> {
  for (const f of leftovers) {
    await remove(f).catch(e => { if (isRetryable(e)) throw e; });
    leftovers.delete(f);
  }
}

const RETRY_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTCONN', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ERR_NOT_CONNECTED',
  'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN']); // เน็ตหลุด/DNS ล้ม: ต่อใหม่ได้เมื่อเน็ตกลับมา
// ข้อความ connection หลุดของ ssh2-sftp-client/ssh2 ซึ่งขึ้นต้นหลัง "name: " เสมอ และของ basic-ftp ซึ่งเป็นข้อความทั้งก้อน (reply ของ FTP ขึ้นต้นด้วยเลข)
// จึงไม่ไปตรงกับชื่อไฟล์ใน path
const RETRY_TEXT = /(^|: )((No SFTP connection|Not connected|Unexpected (end|close) event|No response from server|Timed out while waiting for handshake)\b|Client is closed|Server sent FIN packet|Server closed connection unexpectedly|Socket closed due to transmission error|Timeout (\((control|data) socket\)|when trying to open data connection))/i;
/** retry เฉพาะ error ของ connection (ต่อใหม่แล้วอาจหาย) รวม FTP 421 (ปิด connection) และ 425/426 (data connection / TLS session หลุด) ส่วน 530/550 ฯลฯ ไม่ retry */
export const isRetryable = (e: any) =>
  e?.retry !== false && (RETRY_CODES.has(e?.code) || e?.code === 421 || e?.code === 425 || e?.code === 426 || RETRY_TEXT.test(String(e?.message ?? e)));
export const closedError = () => Object.assign(new Error('Connection closed'), { retry: false });

export const REMOTE_TIMEOUTS = {
  connectMs: 15_000,
  // opMs/transferMs นับตั้งแต่ความคืบหน้าล่าสุด ไม่ใช่เวลารวม: ไฟล์ใหญ่บนเน็ตช้าต้องส่งจนจบได้
  opMs: 25_000,
  transferMs: 300_000,
  idleReconnectMs: 90_000,
};

const RETRY_BACKOFF_MS = [500, 1500, 3000];

/**
 * ตัดคำสั่งที่ค้างเงียบๆ (เช่น NAT ตัดสายหรือ TLS handshake ค้าง) ไม่ให้คิวหมุนค้างตลอดกาล
 * lastProgress (เวลาที่งานคืบหน้าล่าสุด): ถ้าใส่ จะตัดเมื่อเงียบครบ ms เท่านั้น
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void, lastProgress?: () => number): Promise<T> {
  if (!(ms > 0)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = Date.now();
  const timeout = new Promise<never>((_, reject) => {
    const arm = (wait: number) => {
      timer = setTimeout(() => {
        const left = lastProgress ? Math.max(start, lastProgress()) + ms - Date.now() : 0;
        if (left > 0) return arm(left);
        try { onTimeout?.(); } catch { /* ignore */ }
        reject(Object.assign(new Error(`Timeout (${label})`), { code: 'ETIMEDOUT' }));
      }, wait);
      timer.unref?.();
    };
    arm(ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

const CHUNK = 254 * 1024; // write ใหญ่สุดต่อ packet ของ ssh2 กับ OpenSSH: ไม่เพิ่มจำนวนรอบไปกลับจากการส่งทั้งก้อน
/** ส่ง data ทีละก้อน เรียก onChunk ทุกครั้งที่ปลายทางขอก้อนถัดไป (= ก้อนก่อนหน้าไปแล้ว) */
export function chunked(data: Buffer, onChunk: () => void): Readable {
  return Readable.from((function* () {
    for (let i = 0; i < data.length; i += CHUNK) {
      onChunk();
      yield data.subarray(i, i + CHUNK);
    }
  })(), { objectMode: false });
}

/** รับข้อมูลเก็บลง chunks เรียก onChunk ทุกก้อนที่มาถึง */
export function collector(chunks: Buffer[], onChunk: () => void): Writable {
  return new Writable({ write(chunk, _, done) { onChunk(); chunks.push(chunk); done(); } });
}

function forceCloseSftp(c: SftpClient | undefined) {
  if (!c) return;
  try { (c as any).client?.destroy?.(); } catch { /* ignore */ }
  void c.end().catch(() => {});
}

/**
 * rename ทับไม่ได้: ย้ายของเดิมไปเป็น .bak ก่อน ลบได้เมื่อของใหม่เข้าที่แล้วเท่านั้น ถ้าไม่สำเร็จย้ายของเดิมกลับ
 * ย้ายกลับไม่ได้ → error ที่บอกชื่อไฟล์เดิม และห้าม retry (retry: false): retry จะเห็นไฟล์หายแล้วตัดสินผิด
 */
export async function renameAside(ops: { rename(from: string, to: string): Promise<unknown>; remove(path: string): Promise<unknown> }, rel: string, tmp: string, dst: string) {
  const bak = tmpPath(dst, '.bak');
  // ตอบกลับหายระหว่างย้าย: เซิร์ฟเวอร์อาจย้ายไปแล้ว ห้าม retry (retry จะเห็นไฟล์หาย) และบอกว่าไฟล์เดิมอาจอยู่ที่ไหน
  await ops.rename(dst, bak).catch((e: any) => {
    throw Object.assign(new Error(`${rel}: ย้ายไฟล์เดิมออกไม่สำเร็จ ถ้าไฟล์หายจากเซิร์ฟเวอร์ให้ดูที่ ${bak} (${e?.message ?? e})`), { retry: false });
  });
  try {
    await ops.rename(tmp, dst);
  } catch (e: any) {
    await ops.rename(bak, dst).catch(() => {
      throw Object.assign(new Error(`${rel}: ย้ายไฟล์เข้าที่ไม่สำเร็จ ไฟล์เดิมบนเซิร์ฟเวอร์อยู่ที่ ${bak} (${e?.message ?? e})`), { retry: false });
    });
    throw e;
  }
  await ops.remove(bak).catch(() => {}); // ของใหม่เข้าที่แล้ว ลบของเดิมไม่ได้ก็แค่เหลือไฟล์ขยะ (ถูก ignore)
}

// ชื่อจากเซิร์ฟเวอร์เชื่อไม่ได้: ห้ามมีตัวแบ่ง path หรือชี้ขึ้นไปนอกโฟลเดอร์
export const safeName = (n: string) => n !== '' && n !== '.' && n !== '..' && !/[/\\]/.test(n);

export class Remote implements RemoteFs {
  private conn?: Promise<SftpClient>;
  private lastActivity = 0;
  private tail: Promise<unknown> = Promise.resolve();
  // client ของงานที่กำลังรัน: คำสั่งที่เรียกจากในงานนั้น (beforeRename → stat) ใช้ connection เดิมเลย ไม่รอคิวตัวเองจน deadlock และไม่ retry ซ้อน
  private current = new AsyncLocalStorage<SftpClient>();
  private closed = false;
  private interactive = false; // ล็อกอินครั้งล่าสุดผู้ใช้ต้องพิมพ์รหัสเอง หรือกดยกเลิก
  private abortLogin?: (e: unknown) => void; // มีค่าเฉพาะระหว่างล็อกอิน
  private lastProgress = 0;
  private progress = () => { this.lastProgress = Date.now(); };
  private leftovers = new Set<string>();
  onOffline?: (offline: boolean) => void;

  constructor(
    private opts: ConnectOptions,
    private root: string,
    private sleep = (ms: number) => new Promise(r => setTimeout(r, ms)),
    private newClient = () => new SftpClient(),
  ) {}

  abs(rel: string) {
    return posix.join(this.root, rel);
  }

  get asksUser() {
    return this.interactive && !this.conn;
  }

  /**
   * ใช้ connection เดียวกันสำหรับงานที่ต่อคิว; ถ้าปล่อยว่างนานเกิน idleReconnectMs ตัดต่อใหม่กัน NAT ตัดเงียบ
   * ยกเว้น 2FA: ต่อใหม่ = ถามรหัสอีกรอบ จึงใช้สายเดิมไปจน keepalive พบว่าหลุดจริง
   */
  private connect(): { conn: Promise<SftpClient>; reused: boolean } {
    if (this.closed) return { conn: Promise.reject(closedError()), reused: false };
    if (this.conn && !this.interactive && this.lastActivity > 0 && Date.now() - this.lastActivity > REMOTE_TIMEOUTS.idleReconnectMs) {
      const stale = this.conn;
      this.conn = undefined;
      this.lastActivity = 0;
      void stale.then(forceCloseSftp, () => {});
    }
    if (this.conn) return { conn: this.conn, reused: true };
    const c = this.newClient();
    const { hostVerifier, prompt, ...login } = this.opts;
    let abort!: (e: unknown) => void;
    const aborted = new Promise<never>((_, reject) => {
      abort = this.abortLogin = e => { reject(e); forceCloseSftp(c); };
    });
    let asking = 0;
    let answeredAt = 0;
    // เวลาที่รอผู้ใช้ตอบไม่นับเป็น timeout ผู้ใช้ยกเลิก = จบการเชื่อมต่อนี้ด้วย error นั้น (คืน undefined)
    const ask = async <T>(fn: () => T | Promise<T>, extraMs = 0): Promise<T | undefined> => {
      asking++;
      try {
        return await fn();
      } catch (e) {
        this.interactive = true;
        abort(e);
        return undefined;
      } finally {
        asking--;
        answeredAt = Date.now() + extraMs;
      }
    };

    // ลองเฉพาะวิธีที่เซิร์ฟเวอร์เปิดรับ: วิธีที่ปิดไว้ก็ถูกนับเป็นล็อกอินผิด (fail2ban)
    const methods: string[] = [];
    if (login.privateKey) methods.push('publickey');
    if (login.agent) methods.push('agent');
    if (login.password !== undefined) methods.push('password');
    if (prompt) methods.push(...Array(3).fill('keyboard-interactive')); // พิมพ์รหัส 2FA ผิดได้เหมือน ssh
    let last = '';
    let typed = false;
    let retryPrompt = true; // false = คำตอบรอบก่อนมาจากรหัสที่จำไว้ล้วนๆ ลองซ้ำก็ผิดเหมือนเดิม
    const authHandler = (left: string[] | null, partial: boolean | null) => {
      if (!left) return 'none'; // ถามก่อนว่าเซิร์ฟเวอร์เปิดรับวิธีไหน
      if (last === 'password' && !partial) retryPrompt = false;
      const i = methods.findIndex(m => left.includes(m === 'agent' ? 'publickey' : m));
      if (i < 0 || (methods[i] === 'keyboard-interactive' && !retryPrompt)) return false;
      [last] = methods.splice(i, 1);
      if (last === 'keyboard-interactive') retryPrompt = false;
      return last;
    };
    if (prompt) {
      c.on('keyboard-interactive', (_name: string, instructions: string, _lang: string, prompts: { prompt: string; echo?: boolean }[], finish: (answers: string[]) => void) => {
        void ask(async () => {
          const answers: string[] = [];
          for (const q of prompts) {
            if (login.password !== undefined && isPasswordPrompt(q.prompt)) {
              answers.push(login.password);
            } else {
              typed = retryPrompt = true;
              answers.push(await prompt(`${instructions} ${q.prompt}`.trim(), !q.echo));
            }
          }
          return answers;
        }, TWO_FACTOR_MS).then(answers => { if (answers) finish(answers); });
      });
    }
    const connectPromise = c.connect({
      ...login,
      hostVerifier: hostVerifier && ((key: Buffer, verify: (ok: boolean) => void) => {
        void ask(() => hostVerifier(key)).then(ok => { if (ok !== undefined && this.conn === p) verify(ok); });
      }),
      tryKeyboard: Boolean(prompt),
      authHandler: authHandler as any,
      readyTimeout: 0, // withTimeout ข้างล่างจับเวลาแทน เพราะต้องหยุดนับระหว่างรอผู้ใช้
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
    }).then(() => {
      this.abortLogin = undefined;
      this.interactive = typed;
      return c;
    });
    const p = withTimeout(Promise.race([connectPromise, aborted]), REMOTE_TIMEOUTS.connectMs, 'SFTP connect', () => {
      if (this.conn === p) this.conn = undefined;
      forceCloseSftp(c);
    }, () => (asking ? Date.now() : answeredAt));
    c.on('close', () => { if (this.conn === p) this.conn = undefined; });
    this.conn = p;
    return { conn: p, reused: false };
  }

  /** ssh2-sftp-client ใช้ flag/temp listener ร่วมกันบน client เดียว: ต่อคิวทีละงาน และให้คำสั่งซ้อนในงานเดิมใช้ client เดิมผ่าน AsyncLocalStorage */
  private run<T>(fn: (c: SftpClient) => Promise<T>, timeoutMs = REMOTE_TIMEOUTS.opMs): Promise<T> {
    if (this.closed) return Promise.reject(closedError());
    const inside = this.current.getStore();
    if (inside) return fn(inside); // error ขึ้นไปให้งานข้างนอก retry ทั้งงาน
    const task = this.tail.then(() => this.attempt(fn, timeoutMs));
    this.tail = task.catch(() => {});
    return task;
  }

  private async attempt<T>(fn: (c: SftpClient) => Promise<T>, timeoutMs: number): Promise<T> {
    let retriedStale = false;
    for (let attempt = 0; ; ) {
      if (this.closed) throw closedError();
      const { conn, reused } = this.connect();
      let c: SftpClient | undefined;
      try {
        c = await conn;
        if (this.closed) {
          if (this.conn === conn) this.conn = undefined;
          forceCloseSftp(c);
          throw closedError();
        }
        const result = await withTimeout(
          this.current.run(c, () => fn(c!)),
          timeoutMs,
          'SFTP operation',
          () => {
            if (this.conn === conn) this.conn = undefined;
            forceCloseSftp(c);
          },
          () => this.lastProgress,
        );
        this.lastActivity = Date.now();
        this.onOffline?.(false);
        return result;
      } catch (e) {
        if (this.closed) {
          if (this.conn === conn) this.conn = undefined;
          forceCloseSftp(c);
          throw closedError();
        }
        const retryable = isRetryable(e);
        // connection ใช้ไม่ได้ (หลุด หรือ connect ไม่สำเร็จ): ทิ้งเฉพาะตัวที่ call นี้ใช้
        if (retryable || !c) {
          if (this.conn === conn) this.conn = undefined;
          this.lastActivity = 0;
          forceCloseSftp(c);
        }
        if (!retryable) throw e;
        // connection เดิมที่เปิดค้างไว้ถูกตัด/timeout: ต่อใหม่ทันทีไม่ต้องรอ sleep และไม่หักรอบ retry
        if (reused && !retriedStale) {
          retriedStale = true;
          continue;
        }
        if (attempt >= RETRY_BACKOFF_MS.length) { this.onOffline?.(true); throw e; }
        await this.sleep(RETRY_BACKOFF_MS[attempt]);
        attempt++;
      }
    }
  }

  stat(rel: string): Promise<FileStat | undefined> {
    return this.run(async c => {
      const s = await c.stat(this.abs(rel)).catch((e: any) => {
        if (e?.code === 'ENOENT' || e?.code === 2) return undefined;
        throw e;
      });
      // stat ตาม symlink: link ไปหาไฟล์นับเป็นไฟล์ โฟลเดอร์ไม่นับ
      return s?.isFile ? { mtime: s.modifyTime, size: s.size } : undefined;
    });
  }

  get(rel: string): Promise<Buffer> {
    return this.run(async c => {
      const chunks: Buffer[] = [];
      await c.get(this.abs(rel), collector(chunks, this.progress));
      return Buffer.concat(chunks);
    }, REMOTE_TIMEOUTS.transferMs);
  }

  /** อัปโหลดเป็น .sftp-tmp ก่อน เรียก beforeRename (โยน error เพื่อยกเลิก) แล้วค่อย rename ทับ */
  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat> {
    const dst = this.abs(rel);
    return this.run(async c => {
      let tmp = '';
      await removeLeftovers(this.leftovers, f => c.delete(f, true));
      await this.ensureDir(c, posix.dirname(dst));
      try {
        await putTmp(dst, f => c.put(chunked(data, this.progress), f), f => { tmp = f; });
        await beforeRename();
        // รักษาสิทธิ์ไฟล์เดิมบน Linux (เช่น 0755, 0600) ถ้าไฟล์ปลายทางมีอยู่แล้ว
        const prev = await c.stat(dst).catch((e: any) => {
          if (e?.code === 'ENOENT' || e?.code === 2) return undefined;
          throw e;
        });
        const existed = Boolean(prev && prev.isFile !== false);
        const mode = existed && typeof prev?.mode === 'number' ? prev.mode & 0o7777 : 0;
        if (mode && typeof c.chmod === 'function') {
          await c.chmod(tmp, mode).catch(() => {});
        }
        try {
          await c.posixRename(tmp, dst);
        } catch (e: any) {
          // เฉพาะเซิร์ฟเวอร์ที่ไม่มี posix-rename error อื่น (หลุด, ไม่มีสิทธิ์) ห้ามแตะไฟล์จริง
          if (!/does not support/i.test(String(e?.message))) throw e;
          try {
            // ลอง rename ธรรมดาก่อน (สำเร็จสำหรับไฟล์ใหม่ หรือเซิร์ฟเวอร์ที่ยอม rename ทับ)
            await c.rename(tmp, dst);
          } catch (re: any) {
            if (isRetryable(re) || isDenied(re) || !existed) throw re;
            await renameAside({ rename: (a, b) => c.rename(a, b), remove: f => c.delete(f, true) }, rel, tmp, dst);
          }
        }
      } catch (e) {
        await c.delete(tmp, true).catch(() => { this.leftovers.add(tmp); });
        throw e;
      }
      const s = await c.stat(dst);
      return { mtime: s.modifyTime, size: s.size };
    }, REMOTE_TIMEOUTS.transferMs);
  }

  writeFile(rel: string, data: Buffer): Promise<void> {
    return this.run(async c => {
      await this.ensureDir(c, posix.dirname(this.abs(rel)));
      await c.put(data, this.abs(rel));
    });
  }

  delete(rel: string): Promise<void> {
    return this.run(async c => { await c.delete(this.abs(rel), true); });
  }

  list(relDir: string, _opts?: ListOptions): Promise<RemoteEntry[]> {
    return this.run(async c =>
      (await c.list(this.abs(relDir)))
        .filter(e => (e.type === 'd' || e.type === '-') && safeName(e.name))
        .map(e => ({ rel: posix.join(relDir, e.name), isDir: e.type === 'd', stat: { mtime: e.modifyTime, size: e.size } })),
    );
  }

  async end(): Promise<void> {
    this.closed = true;
    this.abortLogin?.(closedError()); // ไม่รอคนตอบรหัสของสายที่ไม่ใช้แล้ว
    const conn = this.conn;
    this.conn = undefined;
    const c = await conn?.catch(() => undefined);
    await c?.end().catch(() => {});
  }

  private async ensureDir(c: SftpClient, dir: string) {
    const ensure = async () => { if (!(await c.exists(dir))) await c.mkdir(dir, true); };
    await ensure().catch(ensure); // งานอื่นใน pool อาจสร้างโฟลเดอร์ระดับเดียวกันพร้อมกัน: ลองอีกรอบหลังมันสร้างเสร็จ
  }
}
