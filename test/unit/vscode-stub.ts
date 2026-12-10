// vitest alias สำหรับ 'vscode': มีแค่ส่วนที่ ui.ts ใช้ ไฟล์จริงผ่าน node:fs
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

export class Uri {
  constructor(readonly fsPath: string) {}
  static file(p: string) { return new Uri(p); }
  toString() { return `file://${this.fsPath}`; }
}

export const workspace = {
  textDocuments: [] as { uri: Uri; isDirty: boolean }[],
  fs: {
    readFile: (u: Uri) => readFile(u.fsPath),
    writeFile: (u: Uri, c: Uint8Array) => writeFile(u.fsPath, c),
    rename: (a: Uri, b: Uri, _o?: { overwrite?: boolean }) => rename(a.fsPath, b.fsPath),
    delete: (u: Uri) => rm(u.fsPath),
  },
};

export const window = {
  showWarningMessage: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  showErrorMessage: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  setStatusBarMessage: () => ({ dispose() {} }),
};
