# Changelog

## 0.2.1

- **Search is faster to use.** The search box opens at once and fills in while the server is read, shallow folders first, so you can search before it finishes. The title shows which folder is being read. The finished list is saved for the workspace, so the next search is instant, even after restarting VS Code. Pick **โหลดรายการไฟล์ใหม่** to read it again.

## 0.2.0

- **FTP and FTPS** (`"protocol": "ftp"`). FTPS (explicit TLS) is the default. The server certificate is remembered on first connection, like an SSH host key, and checked on every connection, data connections included. `"secure": false` allows plain FTP, with a warning. Configs from the old SFTP extension work unchanged.
- **Right-click Upload / Download** for files and folders, in the Explorer and the Remote Explorer. Uploads still go through the conflict check.
- **Search Remote Files:** a 🔍 button in the Remote Explorer searches file names across the server. The list is cached until you refresh.
- The Remote Explorer has its own icon in the Activity Bar.
- A clear message when the port isn't SSH (for example, port 21 with `"protocol": "sftp"`).
- Fixed: uploading a new folder with subfolders could fail for some files, because parallel uploads created the same folder at the same time.
- Fixed: on servers that can't rename over a file, the old file is moved aside instead of deleted first, so a failed upload never loses both copies.

## 0.1.0

First release.

- Upload on save, with a conflict check that names the teammate who changed the file.
- Conflict resolution: diff, 3-way merge, overwrite, cancel.
- Atomic uploads: a temp file, then a rename only if the server copy is still the one that was checked.
- Sync Folder, Download Folder, Upload File and Download File.
- A watcher for open files and a Remote Explorer view.
- Host key check on first connection, and password storage in VS Code secret storage.
