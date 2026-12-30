import { Client, FTPContext } from 'basic-ftp';
import { AsyncLocalStorage } from 'node:async_hooks';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { FileStat } from './conflict';
import { ListOptions, REMOTE_TIMEOUTS, RemoteEntry, RemoteFs, chunked, closedError, collector, isRetryable, putTmp, removeLeftovers, renameAside, safeName, withTimeout } from './remote';

export interface FtpOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  secure: boolean; // FTPS แบบ explicit (AUTH TLS)
  /** TOFU: รับ fingerprint256 ของใบรับรอง คืน false = ไม่ตรง ไม่ยอมต่อ, โยน error = ผู้ใช้ยกเลิก */
  certVerifier?: (fingerprint: string) => boolean | Promise<boolean>;
}

// reply ถาวรของเซิร์ฟเวอร์ที่ไม่ยอม rename ทับไฟล์ที่มีอยู่ (เช่น IIS, Pure-FTPd) ไม่ใช่ error ของ connection
const isOverwriteRefused = (e: any) => typeof e?.code === 'number' && e.code >= 500 && /\b(?:already|file) exists\.?$/i.test(String(e.message));
const hostDenied = (host: string, fp: string | undefined) => new Error(`Host denied: ใบรับรอง FTPS ของ ${host} ไม่ตรงกับที่จำไว้ (${fp})`);
// stat กับ list ต้องได้ mtime เท่ากันเป๊ะ (fast path เอาไปเทียบกัน) เซิร์ฟเวอร์บางตัวให้เศษวินาทีไม่เท่ากัน: ใช้แค่วินาที
const toSeconds = (ms: number) => Math.floor(ms / 1000) * 1000;
const mlsxDate = (v: string) => Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8), +v.slice(8, 10), +v.slice(10, 12), +v.slice(12, 14));

const RETRY_BACKOFF_MS = [500, 1500, 3000];

export class FtpRemote implements RemoteFs {
  private client?: Client;
  private lastActivity = 0;
  private pinned?: string; // fingerprint ใบรับรองของ control connection ที่ผ่าน TOFU แล้ว data connection ต้องตรงกัน
  private mlst = false;
  private tail: Promise<unknown> = Promise.resolve();
  // client ของงานที่กำลังรัน: คำสั่งที่เรียกจากในงานนั้น (beforeRename → stat) รันเลย ไม่งั้นรอคิวตัวเองจน deadlock
  private current = new AsyncLocalStorage<Client>();
  private closed = false;
  private lastProgress = 0;
  private progress = () => { this.lastProgress = Date.now(); };
  private leftovers = new Set<string>();
  asksUser = false; // ค้างเป็น true หลังผู้ใช้กดไม่ยืนยันใบรับรอง จนกว่าจะเชื่อมต่อใหม่ได้
  onOffline?: (offline: boolean) => void;

  constructor(
    private opts: FtpOptions,
    private root: string,
    private sleep = (ms: number) => new Promise(r => setTimeout(r, ms)),
    private newClient = () => new Client(15_000),
  ) {}

  abs(rel: string) {
    return posix.join(this.root, rel);
  }

  private async connect(): Promise<{ client: Client; reused: boolean }> {
    if (this.closed) throw closedError();
    if (this.client && !this.client.closed) {
      if (this.lastActivity > 0 && Date.now() - this.lastActivity > REMOTE_TIMEOUTS.idleReconnectMs) {
        this.drop(); // ปล่อยว่างนานเกิน: ปิดแล้วต่อใหม่ทันที กันส่งคำสั่งเข้า socket ที่โดน NAT/เซิร์ฟเวอร์ตัดเงียบ
      } else {
        return { client: this.client, reused: true };
      }
    }
    const c = (this.client = this.newClient());
    const { host, port, username, password, secure, certVerifier } = this.opts;
    let asking = false;
    let answeredAt = 0;
    const verify = async (fp: string) => {
      asking = this.asksUser = true;
      try {
        const ok = !certVerifier || await certVerifier(fp);
        this.asksUser = false;
        return ok;
      } finally {
        asking = false;
        answeredAt = Date.now();
      }
    };
    // ครอบ connect + useTLS (upgradeSocket ของ basic-ftp ไม่มี timeout!) + login ด้วย hard timeout
    const open = async () => {
      await c.connect(host, port);
      if (secure) {
        // ใบรับรองของเซิร์ฟเวอร์ทั่วไปมัก self-signed หรือออกให้ชื่ออื่น จึงไม่ตรวจแบบ CA แต่จำ fingerprint แบบ host key ของ SSH แทน
        await c.useTLS({ host, rejectUnauthorized: false, checkServerIdentity: () => undefined })
          .catch(e => { throw isRetryable(e) ? e : Object.assign(e, { tlsFailed: true }); });
        // ตรวจก่อน login: ถ้าเป็นเครื่องปลอมหรือไม่มีใบรับรอง รหัสผ่านต้องไม่ถูกส่งไป
        const fp = (c.ftp.socket as TLSSocket).getPeerCertificate?.()?.fingerprint256;
        if (!fp) {
          c.close();
          throw hostDenied(host, fp);
        }
        if (!(await verify(fp))) {
          c.close();
          throw hostDenied(host, fp);
        }
        this.pinned = fp;
        this.pinDataConnections(c);
      }
      await c.login(username, password);
      await c.useDefaultSettings();
      this.mlst = c.availableListCommands[0] === 'MLSD'; // useDefaultSettings เลือก MLSD เมื่อ FEAT มี MLST
      // ensureDir/cd เปลี่ยน cwd: root แบบ relative ต้องแปลงเป็น path เต็มครั้งเดียว ไม่งั้นจะลึกลงไปเรื่อยๆ
      if (!this.root.startsWith('/')) this.root = posix.join(await c.pwd(), this.root);
      if (this.closed) { this.drop(); throw closedError(); }
      return c;
    };
    await withTimeout(open(), REMOTE_TIMEOUTS.connectMs, 'FTP connect', () => this.drop(), () => (asking ? Date.now() : answeredAt)); // เวลาที่รอผู้ใช้ยืนยันไม่นับ
    return { client: c, reused: false };
  }

  /**
   * basic-ftp เปิด data connection ด้วย tlsOptions ของ control (ไม่ตรวจใบรับรอง) จึงตรวจซ้ำทุก data connection
   * ตอน handshake เสร็จ ก่อนมีข้อมูลรับหรือส่ง ไม่ตรง → destroy ซึ่ง basic-ftp ยกเลิกงานด้วย error นั้น
   */
  private pinDataConnections(c: Client) {
    let strategy = c.prepareTransfer;
    Object.defineProperty(c, 'prepareTransfer', {
      configurable: true,
      get: () => async (ftp: FTPContext) => {
        const res = await strategy(ftp);
        const s = ftp.dataSocket as TLSSocket | undefined;
        if (!s) return res;
        const check = () => {
          // session ที่ resume ได้มาจาก handshake ที่ตรวจแล้วเท่านั้น (เครื่องปลอมไม่มี secret ของ session) และไม่มีใบรับรองให้ดู
          if (s.isSessionReused()) return;
          const fp = s.getPeerCertificate?.()?.fingerprint256;
          if (!this.pinned || !fp || fp !== this.pinned) s.destroy(hostDenied(this.opts.host, fp));
        };
        // ห้ามดูจาก getCipher()/ใบรับรอง: ตอนขอ resume session ทั้งสองค่ามาจาก session เก่าตั้งแต่ก่อน handshake
        // ตรวจตอนนั้นจะผ่านทั้งที่ยังไม่รู้ว่าปลายทางเป็นใคร
        if ((s as any).secureConnecting === false) {
          check();
        } else {
          // กัน TLS handshake บน data connection ค้าง (เช่น Plesk/firewall ตัด passive port) ไม่ให้รอจนครบ transferMs
          const timer = setTimeout(() => {
            s.destroy(Object.assign(new Error('Timeout (FTPS data handshake)'), { code: 'ETIMEDOUT' }));
          }, REMOTE_TIMEOUTS.connectMs);
          timer.unref?.();
          const clear = () => clearTimeout(timer);
          s.once('close', clear);
          s.once('error', clear);
          // basic-ftp ก็ดู getCipher() ก่อนเริ่มส่ง: บังคับให้รอ handshake จริง ไม่งั้นไฟล์ว่างปิดสายกลาง handshake จนอัปโหลดไม่ได้
          const getCipher = s.getCipher;
          s.getCipher = () => undefined as any;
          s.once('secureConnect', () => {
            s.getCipher = getCipher;
            clear();
            check();
            // ไฟล์ว่างปิดสายทันที: ถ้าข้อความจบ handshake ยังค้างอยู่ในเครื่อง เซิร์ฟเวอร์จะเห็นสายหลุดกลาง handshake
            // write ว่างไม่ส่งข้อมูล แต่ Node จะส่งของที่ค้างให้หมดก่อนปิดสาย
            if (!s.destroyed) s.write(Buffer.alloc(0));
          });
        }
        return res;
      },
      set: v => { strategy = v; }, // basic-ftp เปลี่ยนเป็น strategy (EPSV/PASV) ที่ใช้ได้หลังลองครั้งแรก
    });
  }

  private drop() {
    this.client?.close();
    this.client = undefined;
    this.pinned = undefined;
    this.lastActivity = 0;
  }

  /** basic-ftp รันได้ทีละงาน: ทุกงานต่อคิวเดียวกัน retry เฉพาะ error ของ connection แบบเดียวกับ Remote */
  private run<T>(fn: (c: Client) => Promise<T>, timeoutMs = REMOTE_TIMEOUTS.opMs): Promise<T> {
    if (this.closed) return Promise.reject(closedError());
    const inside = this.current.getStore();
    // คำสั่งซ้อนในงานที่กำลังรันใช้ client เดียวกัน ต้องเรียกทีละคำสั่ง (await) ห้าม Promise.all
    if (inside) return fn(inside); // error ขึ้นไปให้งานข้างนอก retry ทั้งงาน
    const task = this.tail.then(() => this.attempt(fn, timeoutMs));
    this.tail = task.catch(() => {});
    return task;
  }

  private async attempt<T>(fn: (c: Client) => Promise<T>, timeoutMs: number): Promise<T> {
    let retriedStale = false;
    for (let attempt = 0; ; ) {
      if (this.closed) throw closedError();
      let c: Client | undefined;
      let reused = false;
      try {
        const res = await this.connect();
        c = res.client;
        reused = res.reused;
        if (this.closed) { this.drop(); throw closedError(); }
        const result = await withTimeout(
          this.current.run(c, () => fn(c!)),
          timeoutMs,
          'FTP operation',
          () => this.drop(),
          () => this.lastProgress,
        );
        this.lastActivity = Date.now();
        this.onOffline?.(false);
        return result;
      } catch (e) {
        if (this.closed) { this.drop(); throw closedError(); }
        const retryable = isRetryable(e);
        if (retryable || !c) this.drop(); // connection ใช้ไม่ได้ (หลุด หรือ connect/login ไม่สำเร็จ)
        if (!retryable) throw e;
        // connection เดิมที่เปิดค้างไว้ถูกเซิร์ฟเวอร์ตัด (421/FIN/timeout): ต่อใหม่ทันทีไม่ต้องรอ sleep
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

  /** MLST ใช้ fact ชุดเดียวกับ MLSD ของ list (MDTM บางเซิร์ฟเวอร์เป็นเวลาท้องถิ่น) ไม่มี MLST → SIZE + MDTM ซึ่ง list ก็ใช้ตอนไม่มีเวลา */
  private async statOf(c: Client, path: string): Promise<FileStat | undefined> {
    try {
      if (this.mlst) {
        let res: { message: string } | undefined;
        try {
          res = await c.send(`MLST ${path}`);
        } catch (e: any) {
          // บางเซิร์ฟเวอร์ประกาศ MLST ใน FEAT แต่ไม่รองรับคำสั่ง MLST จริง → ปิดแล้ว fallback เป็น SIZE + MDTM
          if (e?.code === 500 || e?.code === 502 || e?.code === 504) this.mlst = false;
          else throw e;
        }
        if (res) {
          const line = res.message.split(/\r?\n/).find(l => l.startsWith(' ')) ?? '';
          const facts = new Map(line.trim().split(' ')[0].split(';').map(f => [f.slice(0, f.indexOf('=')).toLowerCase(), f.slice(f.indexOf('=') + 1)]));
          const type = facts.get('type')?.toLowerCase();
          if (type === 'dir' || type === 'cdir' || type === 'pdir') return undefined;
          // type อื่น (เช่น symlink): SIZE/MDTM ตาม link ไปหาไฟล์ เหมือน stat ของ SFTP
          if (type === 'file') {
            const modify = facts.get('modify') ?? '';
            const sizeRaw = facts.get('size') ?? '';
            const mtime = /^\d{14}/.test(modify) ? mlsxDate(modify) : Number.NaN;
            const size = sizeRaw !== '' ? Number(sizeRaw) : Number.NaN;
            if (Number.isFinite(mtime) && Number.isFinite(size) && size >= 0) return { mtime: toSeconds(mtime), size };
          }
        }
      }
      const size = await c.size(path);
      return { mtime: toSeconds((await c.lastMod(path)).getTime()), size };
    } catch (e: any) {
      if (e?.code === 550) return undefined; // ไม่มีไฟล์ หรือเป็นโฟลเดอร์
      throw e;
    }
  }

  stat(rel: string): Promise<FileStat | undefined> {
    return this.run(c => this.statOf(c, this.abs(rel)));
  }

  get(rel: string): Promise<Buffer> {
    return this.run(async c => {
      // ถามก่อนว่ามีไฟล์ไหม: RETR ไฟล์ที่ไม่มี เซิร์ฟเวอร์ตอบ 550 แล้วตัด data connection ที่เปิดรอไว้
      // basic-ftp จะได้ 550 หรือ error ของ socket แล้วแต่อะไรมาก่อน ซึ่งอย่างหลังดูเหมือนเน็ตหลุด
      const abs = this.abs(rel);
      const expectedSize = await c.size(abs);
      const chunks: Buffer[] = [];
      await c.downloadTo(collector(chunks, this.progress), abs);
      const data = Buffer.concat(chunks);
      // กัน data connection หลุดกลางทางแล้ว basic-ftp คืนข้อมูลไม่ครบโดยไม่มี error: retry บน connection ใหม่
      if (data.length < expectedSize) {
        throw Object.assign(new Error(`Incomplete download of ${rel}: expected ${expectedSize} bytes, got ${data.length}`), { code: 'ECONNRESET' });
      }
      return data;
    }, REMOTE_TIMEOUTS.transferMs);
  }

  putAtomic(rel: string, data: Buffer, beforeRename: () => Promise<void>): Promise<FileStat> {
    return this.run(async c => {
      const dst = this.abs(rel); // หลัง connect: root แบบ relative แปลงเป็น path เต็มแล้ว
      let tmp = '';
      await removeLeftovers(this.leftovers, f => c.remove(f));
      await c.ensureDir(posix.dirname(dst)); // เปลี่ยน cwd: ทุกคำสั่งในไฟล์นี้จึงใช้ path เต็ม
      try {
        await putTmp(dst, f => c.uploadFrom(chunked(data, this.progress), f), f => { tmp = f; });
        await beforeRename();
        try {
          await c.rename(tmp, dst);
        } catch (e) {
          // เฉพาะเซิร์ฟเวอร์ที่ไม่ยอม rename ทับ error อื่น (หลุด, ไม่มีสิทธิ์) ห้ามแตะไฟล์จริง
          if (!isOverwriteRefused(e)) throw e;
          await renameAside({ rename: (a, b) => c.rename(a, b), remove: f => c.remove(f) }, rel, tmp, dst);
        }
      } catch (e) {
        await c.remove(tmp).catch((re: any) => { if (re?.code !== 550) this.leftovers.add(tmp); });
        throw e;
      }
      const s = await this.statOf(c, dst);
      if (!s) throw new Error(`${rel} หายไปหลังอัปโหลด`);
      return s;
    }, REMOTE_TIMEOUTS.transferMs);
  }

  writeFile(rel: string, data: Buffer): Promise<void> {
    return this.run(async c => {
      await c.ensureDir(posix.dirname(this.abs(rel)));
      await c.uploadFrom(Readable.from(data), this.abs(rel));
    });
  }

  delete(rel: string): Promise<void> {
    return this.run(async c => { await c.remove(this.abs(rel)); });
  }

  list(relDir: string, opts?: ListOptions): Promise<RemoteEntry[]> {
    const needStat = opts?.needStat ?? true;
    return this.run(async c => {
      const absDir = this.abs(relDir);
      await c.cd(absDir); // โฟลเดอร์ไม่มี → 550 ทาง control connection (เหตุผลเดียวกับ get)
      const out: RemoteEntry[] = [];
      for (const f of await c.list(absDir)) {
        if (!(f.isFile || f.isDirectory) || !safeName(f.name)) continue;
        const rel = posix.join(relDir, f.name);
        // ไม่มีเวลา (เซิร์ฟเวอร์ไม่มี MLSD): stat ทีละไฟล์เฉพาะเมื่อต้องใช้ stat (เช่น sync) ไม่ใช่ตอนแสดงใน Remote Explorer
        const stat = !needStat || f.modifiedAt || f.isDirectory
          ? { mtime: toSeconds(f.modifiedAt?.getTime() ?? 0), size: f.size }
          : await this.statOf(c, this.abs(rel));
        this.progress(); // stat ทีละไฟล์: โฟลเดอร์ใหญ่ใช้เวลารวมเกิน opMs ได้
        if (stat) out.push({ rel, isDir: f.isDirectory, stat });
      }
      return out;
    });
  }

  async end(): Promise<void> {
    this.closed = true;
    this.drop();
  }
}
