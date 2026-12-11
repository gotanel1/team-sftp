// vitest alias สำหรับ 'vscode': มีส่วนที่ ui.ts, watcher.ts, remoteExplorer.ts และ extension.ts ใช้ ไฟล์จริงผ่าน node:fs
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export class Uri {
  readonly scheme: string;
  readonly path: string;
  constructor(readonly fsPath: string, scheme = 'file', uriPath = fsPath.replace(/\\/g, '/')) {
    this.scheme = scheme;
    this.path = uriPath;
  }
  static file(p: string) { return new Uri(p, 'file', p.replace(/\\/g, '/')); }
  static from(c: { scheme: string; path?: string }) {
    const p = c.path ?? '';
    return new Uri(p, c.scheme, p);
  }
  static joinPath(base: Uri, ...segs: string[]) {
    const joined = join(base.fsPath, ...segs);
    return new Uri(joined, base.scheme, joined.replace(/\\/g, '/'));
  }
  toString() {
    return this.scheme === 'file' ? `file://${this.fsPath}` : `${this.scheme}://${this.path}`;
  }
}

export class EventEmitter<T> {
  private listeners = new Set<(e: T) => unknown>();
  readonly event = (listener: (e: T) => unknown) => {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  };
  fire(data?: T) {
    for (const l of [...this.listeners]) l(data as T);
  }
  dispose() {
    this.listeners.clear();
  }
}

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;

export class TreeItem {
  resourceUri?: Uri;
  command?: unknown;
  contextValue?: string;
  constructor(public label: string, public collapsibleState: number = TreeItemCollapsibleState.None) {}
}

export class ThemeColor {
  constructor(public readonly id: string) {}
}

export const StatusBarAlignment = { Left: 1, Right: 2 } as const;
export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 } as const;
export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 } as const;

export class RelativePattern {
  constructor(public base: unknown, public pattern: string) {}
}

export const _events = {
  openDoc: new EventEmitter<{ uri: Uri }>(),
  saveDoc: new EventEmitter<{ uri: Uri }>(),
};

export const workspace = {
  workspaceFolders: undefined as { uri: Uri; name?: string; index?: number }[] | undefined,
  textDocuments: [] as { uri: Uri; isDirty: boolean; save?: () => Promise<boolean> }[],
  fs: {
    readFile: (u: Uri) => readFile(u.fsPath),
    writeFile: async (u: Uri, c: Uint8Array) => {
      await mkdir(dirname(u.fsPath), { recursive: true });
      await writeFile(u.fsPath, c);
    },
    rename: (a: Uri, b: Uri, _o?: { overwrite?: boolean }) => rename(a.fsPath, b.fsPath),
    delete: (u: Uri) => rm(u.fsPath),
    stat: async (u: Uri) => {
      const s = await stat(u.fsPath);
      return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs };
    },
  },
  onDidOpenTextDocument: (cb: (d: { uri: Uri }) => unknown) => _events.openDoc.event(cb),
  onDidSaveTextDocument: (cb: (d: { uri: Uri }) => unknown) => _events.saveDoc.event(cb),
  createFileSystemWatcher: (_pattern: unknown) => {
    const create = new EventEmitter<Uri>();
    const change = new EventEmitter<Uri>();
    const del = new EventEmitter<Uri>();
    return {
      onDidCreate: create.event,
      onDidChange: change.event,
      onDidDelete: del.event,
      _create: create,
      _change: change,
      _delete: del,
      dispose() { create.dispose(); change.dispose(); del.dispose(); },
    };
  },
  registerTextDocumentContentProvider: (_scheme: string, _provider: unknown) => ({ dispose() {} }),
};

export const window = {
  activeTextEditor: undefined as { document: { uri: Uri; isDirty: boolean; save: () => Promise<boolean> } } | undefined,
  tabGroups: { all: [] as { tabs: { input: unknown }[] }[] },
  showWarningMessage: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  showErrorMessage: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  showInformationMessage: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  showInputBox: async (..._a: unknown[]): Promise<string | undefined> => undefined,
  showQuickPick: async (..._a: unknown[]): Promise<unknown> => undefined,
  showTextDocument: async (..._a: unknown[]): Promise<unknown> => undefined,
  setStatusBarMessage: () => ({ dispose() {} }),
  createStatusBarItem: (_alignment?: number, _priority?: number) => ({
    text: '',
    tooltip: undefined as string | undefined,
    command: undefined as string | undefined,
    backgroundColor: undefined as ThemeColor | undefined,
    visible: false,
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() { this.visible = false; },
  }),
  createOutputChannel: (name: string) => ({
    name,
    lines: [] as string[],
    append(v: string) { this.lines.push(v); },
    appendLine(v: string) { this.lines.push(v); },
    clear() { this.lines.length = 0; },
    show(_preserveFocus?: boolean) {},
    hide() {},
    dispose() {},
  }),
  createQuickPick: () => {
    const accept = new EventEmitter<void>();
    const hide = new EventEmitter<void>();
    const qp = {
      items: [] as unknown[],
      selectedItems: [] as unknown[],
      title: '',
      placeholder: '',
      matchOnDescription: false,
      busy: false,
      visible: false,
      onDidAccept: accept.event,
      onDidHide: hide.event,
      _accept: accept,
      _hide: hide,
      show() { this.visible = true; },
      hide() { if (!this.visible) return; this.visible = false; hide.fire(); },
      dispose() { accept.dispose(); hide.dispose(); },
    };
    return qp;
  },
  registerTreeDataProvider: (_id: string, _provider: unknown) => ({ dispose() {} }),
  withProgress: async <T>(
    _opts: unknown,
    task: (progress: { report: (v: unknown) => void }, token: { isCancellationRequested: boolean }) => Promise<T>,
  ): Promise<T> => task({ report() {} }, { isCancellationRequested: false }),
};

export const commands = {
  registerCommand: (_id: string, _cb: (...args: any[]) => unknown) => ({ dispose() {} }),
  executeCommand: async (..._args: unknown[]): Promise<unknown> => undefined,
};

export const env = {
  clipboard: {
    _text: '',
    readText: async () => env.clipboard._text,
    writeText: async (value: string) => { env.clipboard._text = value; },
  },
};
