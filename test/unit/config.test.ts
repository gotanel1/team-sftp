import { describe, it, expect } from 'vitest';
import { parseConfig } from '../../src/config';

const ok = { host: 'h', username: 'u', remotePath: '/var/www/' };

describe('parseConfig', () => {
  it('ใส่ค่า default ให้', () => {
    expect(parseConfig(JSON.stringify(ok))).toEqual({
      host: 'h', port: 22, username: 'u', remotePath: '/var/www', uploadOnSave: true,
      ignore: ['.vscode', '.git', '.sftp-meta'], privateKeyPath: undefined, user: undefined,
    });
  });
  it('รวม ignore ของผู้ใช้', () => {
    expect(parseConfig(JSON.stringify({ ...ok, ignore: ['node_modules', '.git'] })).ignore)
      .toEqual(['.vscode', '.git', '.sftp-meta', 'node_modules']);
  });
  it('ขาด field ที่จำเป็น', () => {
    expect(() => parseConfig(JSON.stringify({ host: 'h' }))).toThrow('sftp.json ต้องมี "username"');
  });
  it('ไม่รับ password ในไฟล์', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, password: 'x' }))).toThrow(/password/);
  });
  it('ไม่รับ protocol อื่น', () => {
    expect(() => parseConfig(JSON.stringify({ ...ok, protocol: 'ftp' }))).toThrow(/sftp/);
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
