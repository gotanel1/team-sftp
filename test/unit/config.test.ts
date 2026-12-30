import { describe, it, expect } from 'vitest';
import { parseConfig, parseConfigFile, stripJsonComments } from '../../src/config';

const ok = { host: 'h', username: 'u', remotePath: '/var/www/' };

describe('stripJsonComments', () => {
  it('ลบ // line comment, /* block comment */ และ trailing comma ได้โดยไม่พัง string', () => {
    const jsonc = `\uFEFF{
      // คอมเมนต์บรรทัดเดี่ยว
      "url": "https://example.com/a/*not-comment*/?x=1", // คอมเมนต์ท้ายบรรทัด
      /* คอมเมนต์
         หลายบรรทัด */
      "quote": "say \\"// still string\\", }",
      "backslash": "C:\\\\dir\\\\", // comment หลัง backslash ที่ escape แล้ว
      "escapedQuoteAfterBackslash": "a\\\\\\"// still inside string",
      "commaInString": "hello, ] and , }",
      "arr": [1, /* inline */ 2, ],
    } // comment ท้ายไฟล์ไม่มี newline`;
    const parsed = JSON.parse(stripJsonComments(jsonc));
    expect(parsed).toEqual({
      url: 'https://example.com/a/*not-comment*/?x=1',
      quote: 'say "// still string", }',
      backslash: 'C:\\dir\\',
      escapedQuoteAfterBackslash: 'a\\"// still inside string',
      commaInString: 'hello, ] and , }',
      arr: [1, 2],
    });
  });

  it('ไม่แปลง syntax ผิด (unclosed comment หรือ comma ลอย) ให้กลายเป็น JSON ถูก', () => {
    expect(() => JSON.parse(stripJsonComments('{"a": 1} /* unclosed'))).toThrow();
    expect(() => JSON.parse(stripJsonComments('{,}'))).toThrow();
    expect(() => JSON.parse(stripJsonComments('[,]'))).toThrow();
    expect(() => JSON.parse(stripJsonComments('[1, ,]'))).toThrow();
  });
});

describe('parseConfig', () => {
  it('ใส่ค่า default ให้', () => {
    expect(parseConfig(JSON.stringify(ok))).toEqual({
      protocol: 'sftp', secure: true, host: 'h', port: 22, username: 'u', remotePath: '/var/www', uploadOnSave: true,
      ignore: ['.vscode', '.git'], privateKeyPath: undefined, user: undefined,
      profile: undefined, confirmUpload: false, danger: false,
    });
  });
  it('รวม ignore ของผู้ใช้', () => {
    expect(parseConfig(JSON.stringify({ ...ok, ignore: ['node_modules', '.git'] })).ignore)
      .toEqual(['.vscode', '.git', 'node_modules']);
  });
  it('ขาด field ที่จำเป็น', () => {
    expect(() => parseConfig(JSON.stringify({ host: 'h' }))).toThrow('team-sftp.json ต้องมี "username"');
  });
  it('agent: true หรือ path ใช้ได้, false ในโปรไฟล์ปิดของ root, ค่าอื่นและ FTP ไม่รับ', () => {
    expect(parseConfig(JSON.stringify({ ...ok, agent: true })).agent).toBe(true);
    expect(parseConfig(JSON.stringify({ ...ok, agent: 'pageant' })).agent).toBe('pageant');
    expect(parseConfig(JSON.stringify({ ...ok, agent: true, profiles: { a: { agent: false } } })).agent).toBeUndefined();
    for (const agent of [1, '', {}]) expect(() => parseConfig(JSON.stringify({ ...ok, agent }))).toThrow(/agent/);
    expect(() => parseConfig(JSON.stringify({ ...ok, privateKeyPath: undefined, protocol: 'ftp', agent: true }))).toThrow(/FTP.*agent/);
  });

  it('ไม่รับ password ในไฟล์', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, passphrase: 'x' }))).toThrow(/passphrase/);
    expect(() => parseConfig(JSON.stringify({ ...ok, password: 'x' }))).toThrow(/password/);
  });
  it('ไม่รับ protocol อื่น', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftps' }))).toThrow('team-sftp.json: "protocol" ต้องเป็น "sftp" หรือ "ftp"');
  });
  it('ftp: port default 21, secure default true (FTPS)', () => {
    expect(parseConfig(JSON.stringify({ ...ok, protocol: 'ftp' }))).toMatchObject({ protocol: 'ftp', port: 21, secure: true });
    expect(parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', port: 2121, secure: false }))).toMatchObject({ port: 2121, secure: false });
  });
  it('secure ต้องเป็น boolean', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', secure: 'true' }))).toThrow(/team-sftp\.json: "secure"/);
  });
  it('ftp ใช้ privateKeyPath ไม่ได้', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', privateKeyPath: '~/.ssh/id' }))).toThrow(/privateKeyPath/);
  });
  it('config ของ SFTP extension เดิมของทีมใช้ได้ทั้งไฟล์ (key ที่ไม่รู้จักถูกข้าม)', () => {
    const team = { name: 'Example-Site', host: '203.0.113.10', protocol: 'ftp', port: 21, username: 'someone', remotePath: '/httpdocs', uploadOnSave: false, useTempFile: false, openSsh: false, downloadOnOpen: false };
    expect(parseConfig(JSON.stringify(team, null, 2))).toEqual({
      protocol: 'ftp', secure: true, host: '203.0.113.10', port: 21, username: 'someone', remotePath: '/httpdocs', uploadOnSave: false,
      ignore: ['.vscode', '.git'], privateKeyPath: undefined, user: undefined,
      profile: undefined, confirmUpload: false, danger: false,
    });
  });
  it('รองรับ JSONC ที่มี comment และ trailing comma ใน team-sftp.json', () => {
    const text = `{
      // server หลัก
      "host": "example.com",
      "username": "alice",
      /* path ปลายทาง */
      "remotePath": "/var/www/app/",
      "confirmUpload": true,
      "danger": true,
      "ignore": ["node_modules", "*.log",],
    }`;
    expect(parseConfig(text)).toMatchObject({
      host: 'example.com',
      username: 'alice',
      remotePath: '/var/www/app',
      confirmUpload: true,
      danger: true,
      ignore: ['.vscode', '.git', 'node_modules', '*.log'],
    });
  });
  it('JSON ผิด', () => expect(() => parseConfig('{')).toThrow(/JSON/));
  it('ignore ต้องเป็น array ของ string', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, ignore: 'node_modules' }))).toThrow('team-sftp.json: "ignore" ต้องเป็น array ของ string');
    expect(() => parseConfig(JSON.stringify({ ...ok, ignore: 5 }))).toThrow('team-sftp.json: "ignore" ต้องเป็น array ของ string');
  });
  it('port ต้องเป็นจำนวนเต็ม 1-65535', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, port: '22' }))).toThrow(/team-sftp\.json: "port"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, port: 0 }))).toThrow(/team-sftp\.json: "port"/);
  });
  it('uploadOnSave, confirmUpload, danger ต้องเป็น boolean', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, uploadOnSave: 'false' }))).toThrow(/team-sftp\.json: "uploadOnSave"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, confirmUpload: 'true' }))).toThrow(/team-sftp\.json: "confirmUpload"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, danger: 1 }))).toThrow(/team-sftp\.json: "danger"/);
  });
  it('privateKeyPath และ user ต้องเป็น string', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, privateKeyPath: 1 }))).toThrow(/team-sftp\.json: "privateKeyPath"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, user: 1 }))).toThrow(/team-sftp\.json: "user"/);
  });
});

describe('parseConfigFile & profiles', () => {
  it('โหมดไม่มี profiles: profileNames ว่าง, defaultProfile เป็น undefined และ resolve(unknown) โยน error', () => {
    const parsed = parseConfigFile(JSON.stringify(ok));
    expect(parsed.profileNames).toEqual([]);
    expect(parsed.defaultProfile).toBeUndefined();
    expect(parsed.resolve()).toMatchObject({ host: 'h', profile: undefined, danger: false, confirmUpload: false });
    expect(() => parsed.resolve('staging')).toThrow(/team-sftp\.json.*staging/);
  });

  it('สืบทอดค่าจาก root, override ใน profile และรวม ignore แบบไม่ซ้ำ', () => {
    const raw = {
      protocol: 'sftp',
      port: 2222,
      username: 'deploy',
      user: 'Alice',
      uploadOnSave: true,
      ignore: ['node_modules', 'dist'],
      defaultProfile: 'staging',
      profiles: {
        staging: {
          host: 'stg.example.com',
          remotePath: '/srv/stg/',
          ignore: ['dist', '*.map'],
        },
        production: {
          host: 'prod.example.com',
          remotePath: '/srv/prod',
          uploadOnSave: false,
          confirmUpload: true,
        },
      },
    };
    const parsed = parseConfigFile(JSON.stringify(raw));
    expect(parsed.profileNames).toEqual(['staging', 'production']);
    expect(parsed.defaultProfile).toBe('staging');

    const stg = parsed.resolve();
    expect(stg).toEqual({
      protocol: 'sftp',
      secure: true,
      host: 'stg.example.com',
      port: 2222,
      username: 'deploy',
      privateKeyPath: undefined,
      remotePath: '/srv/stg',
      uploadOnSave: true,
      ignore: ['.vscode', '.git', 'node_modules', 'dist', '*.map'],
      user: 'Alice',
      profile: 'staging',
      confirmUpload: false,
      danger: false,
    });

    const prod = parseConfig(JSON.stringify(raw), 'production');
    expect(prod).toEqual({
      protocol: 'sftp',
      secure: true,
      host: 'prod.example.com',
      port: 2222,
      username: 'deploy',
      privateKeyPath: undefined,
      remotePath: '/srv/prod',
      uploadOnSave: false,
      ignore: ['.vscode', '.git', 'node_modules', 'dist'],
      user: 'Alice',
      profile: 'production',
      confirmUpload: true,
      danger: true,
    });
  });

  it('ไม่ระบุ defaultProfile → ใช้ชื่อโปรไฟล์แรกเป็น default', () => {
    const parsed = parseConfigFile(JSON.stringify({
      username: 'u',
      remotePath: '/r',
      profiles: {
        dev: { host: 'dev.local' },
        prod: { host: 'prod.local' },
      },
    }));
    expect(parsed.defaultProfile).toBe('dev');
    expect(parsed.resolve().profile).toBe('dev');
    expect(parsed.resolve().host).toBe('dev.local');
  });

  it('เปลี่ยน protocol ใน profile โดยไม่ระบุ port → ใช้ default port ของ protocol ใหม่', () => {
    const parsed = parseConfigFile(JSON.stringify({
      protocol: 'sftp',
      port: 2222,
      username: 'u',
      remotePath: '/r',
      profiles: {
        sftpInherited: { host: 'a' },
        ftpAutoPort: { host: 'b', protocol: 'ftp' },
        ftpCustomPort: { host: 'c', protocol: 'ftp', port: 2121 },
      },
    }));
    expect(parsed.resolve('sftpInherited')).toMatchObject({ protocol: 'sftp', port: 2222 });
    expect(parsed.resolve('ftpAutoPort')).toMatchObject({ protocol: 'ftp', port: 21 });
    expect(parsed.resolve('ftpCustomPort')).toMatchObject({ protocol: 'ftp', port: 2121 });

    const fromFtp = parseConfigFile(JSON.stringify({
      protocol: 'ftp',
      port: 2121,
      username: 'u',
      remotePath: '/r',
      profiles: {
        sftpAutoPort: { host: 'a', protocol: 'sftp' },
        ftpSame: { host: 'b', protocol: 'ftp' },
      },
    }));
    expect(fromFtp.resolve('sftpAutoPort')).toMatchObject({ protocol: 'sftp', port: 22 });
    expect(fromFtp.resolve('ftpSame')).toMatchObject({ protocol: 'ftp', port: 2121 });
  });

  it('ตั้ง danger อัตโนมัติสำหรับชื่อโปรไฟล์ prod/production และรองรับการ override เป็น false/true', () => {
    const parsed = parseConfigFile(JSON.stringify({
      username: 'u',
      remotePath: '/r',
      profiles: {
        prod: { host: '1' },
        production: { host: '2' },
        'web-prod': { host: '3' },
        app_PRODUCTION: { host: '4' },
        'prod-safe': { host: '5', danger: false },
        staging: { host: '6' },
        'staging-strict': { host: '7', danger: true },
        preprod: { host: '8' },
        products: { host: '9' },
      },
    }));
    expect(parsed.resolve('prod').danger).toBe(true);
    expect(parsed.resolve('production').danger).toBe(true);
    expect(parsed.resolve('web-prod').danger).toBe(true);
    expect(parsed.resolve('app_PRODUCTION').danger).toBe(true);
    expect(parsed.resolve('prod-safe').danger).toBe(false);
    expect(parsed.resolve('staging').danger).toBe(false);
    expect(parsed.resolve('staging-strict').danger).toBe(true);
    expect(parsed.resolve('preprod').danger).toBe(false);
    expect(parsed.resolve('products').danger).toBe(false);
  });

  it('สืบทอดและ override confirmUpload/danger จาก root ได้', () => {
    const parsed = parseConfigFile(JSON.stringify({
      username: 'u',
      remotePath: '/r',
      confirmUpload: true,
      danger: true,
      profiles: {
        inherited: { host: 'a' },
        relaxed: { host: 'b', confirmUpload: false, danger: false },
      },
    }));
    expect(parsed.resolve('inherited')).toMatchObject({ confirmUpload: true, danger: true });
    expect(parsed.resolve('relaxed')).toMatchObject({ confirmUpload: false, danger: false });
  });

  it('ปฏิเสธ password ในโปรไฟล์ใดก็ได้ทันทีตั้งแต่ parseConfigFile', () => {
    const raw = {
      username: 'u',
      remotePath: '/r',
      profiles: {
        dev: { host: 'dev' },
        prod: { host: 'prod', password: 'secret' },
      },
    };
    expect(() => parseConfigFile(JSON.stringify(raw))).toThrow(/password.*prod.*team-sftp\.json|team-sftp\.json.*password/);
  });

  it('ปฏิเสธ confirmUpload/danger ที่ไม่ใช่ boolean ในโปรไฟล์', () => {
    expect(() => parseConfigFile(JSON.stringify({
      profiles: { dev: { ...ok, confirmUpload: 'yes' } },
    }))).toThrow(/team-sftp\.json.*confirmUpload/);
    expect(() => parseConfigFile(JSON.stringify({
      profiles: { dev: { ...ok, danger: 0 } },
    }))).toThrow(/team-sftp\.json.*danger/);
  });

  it('โยน error พร้อมรายชื่อโปรไฟล์ที่มีเมื่อขอโปรไฟล์ที่ไม่รู้จัก (รวมถึง key บน prototype)', () => {
    const parsed = parseConfigFile(JSON.stringify({
      profiles: { dev: ok, prod: { ...ok, host: 'p' } },
    }));
    expect(() => parsed.resolve('qa')).toThrow(/team-sftp\.json.*qa.*dev, prod/);
    expect(() => parsed.resolve('toString')).toThrow(/team-sftp\.json.*toString.*dev, prod/);
  });

  it('ตรวจสอบ profiles และ defaultProfile ให้ถูกต้อง', () => {
    expect(() => parseConfigFile(JSON.stringify({ profiles: {} }))).toThrow(/profiles/);
    expect(() => parseConfigFile(JSON.stringify({ profiles: [ok] }))).toThrow(/profiles/);
    expect(() => parseConfigFile(JSON.stringify({ profiles: { dev: 'bad' } }))).toThrow(/dev/);
    expect(() => parseConfigFile(JSON.stringify({ ...ok, defaultProfile: 'dev' }))).toThrow(/defaultProfile/);
    expect(() => parseConfigFile(JSON.stringify({ defaultProfile: 'missing', profiles: { dev: ok } }))).toThrow(/defaultProfile.*dev/);
    expect(() => parseConfigFile(JSON.stringify({ defaultProfile: 'constructor', profiles: { dev: ok } }))).toThrow(/defaultProfile/);
    expect(() => parseConfigFile(JSON.stringify({ defaultProfile: 123, profiles: { dev: ok } }))).toThrow(/defaultProfile/);
  });
});
