import { describe, it, expect } from 'vitest';
import { parseConfig } from '../../src/config';

const ok = { host: 'h', username: 'u', remotePath: '/var/www/' };

describe('parseConfig', () => {
  it('ใส่ค่า default ให้', () => {
    expect(parseConfig(JSON.stringify(ok))).toEqual({
      protocol: 'sftp', secure: true, host: 'h', port: 22, username: 'u', remotePath: '/var/www', uploadOnSave: true,
      ignore: ['.vscode', '.git'], privateKeyPath: undefined, user: undefined,
    });
  });
  it('รวม ignore ของผู้ใช้', () => {
    expect(parseConfig(JSON.stringify({ ...ok, ignore: ['node_modules', '.git'] })).ignore)
      .toEqual(['.vscode', '.git', 'node_modules']);
  });
  it('ขาด field ที่จำเป็น', () => {
    expect(() => parseConfig(JSON.stringify({ host: 'h' }))).toThrow('sftp.json ต้องมี "username"');
  });
  it('ไม่รับ password ในไฟล์', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, password: 'x' }))).toThrow(/password/);
  });
  it('ไม่รับ protocol อื่น', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftps' }))).toThrow('sftp.json: "protocol" ต้องเป็น "sftp" หรือ "ftp"');
  });
  it('ftp: port default 21, secure default true (FTPS)', () => {
    expect(parseConfig(JSON.stringify({ ...ok, protocol: 'ftp' }))).toMatchObject({ protocol: 'ftp', port: 21, secure: true });
    expect(parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', port: 2121, secure: false }))).toMatchObject({ port: 2121, secure: false });
  });
  it('secure ต้องเป็น boolean', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', secure: 'true' }))).toThrow(/sftp.json: "secure"/);
  });
  it('ftp ใช้ privateKeyPath ไม่ได้', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftp', privateKeyPath: '~/.ssh/id' }))).toThrow(/privateKeyPath/);
  });
  it('config ของ SFTP extension เดิมของทีมใช้ได้ทั้งไฟล์ (key ที่ไม่รู้จักถูกข้าม)', () => {
    const team = { name: 'Example-Site', host: '203.0.113.10', protocol: 'ftp', port: 21, username: 'someone', remotePath: '/httpdocs', uploadOnSave: false, useTempFile: false, openSsh: false, downloadOnOpen: false };
    expect(parseConfig(JSON.stringify(team, null, 2))).toEqual({
      protocol: 'ftp', secure: true, host: '203.0.113.10', port: 21, username: 'someone', remotePath: '/httpdocs', uploadOnSave: false,
      ignore: ['.vscode', '.git'], privateKeyPath: undefined, user: undefined,
    });
  });
  it('JSON ผิด', () => expect(() => parseConfig('{')).toThrow(/JSON/));
  it('ignore ต้องเป็น array ของ string', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, ignore: 'node_modules' }))).toThrow('sftp.json: "ignore" ต้องเป็น array ของ string');
    expect(() => parseConfig(JSON.stringify({ ...ok, ignore: 5 }))).toThrow('sftp.json: "ignore" ต้องเป็น array ของ string');
  });
  it('port ต้องเป็นจำนวนเต็ม 1-65535', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, port: '22' }))).toThrow(/sftp.json: "port"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, port: 0 }))).toThrow(/sftp.json: "port"/);
  });
  it('uploadOnSave ต้องเป็น boolean', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, uploadOnSave: 'false' }))).toThrow(/sftp.json: "uploadOnSave"/);
  });
  it('privateKeyPath และ user ต้องเป็น string', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, privateKeyPath: 1 }))).toThrow(/sftp.json: "privateKeyPath"/);
    expect(() => parseConfig(JSON.stringify({ ...ok, user: 1 }))).toThrow(/sftp.json: "user"/);
  });
});
