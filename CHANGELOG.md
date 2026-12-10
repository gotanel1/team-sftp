# Changelog

## 0.1.0

First release.

- Upload on save, with a conflict check that names the teammate who changed the file.
- Conflict resolution: diff, 3-way merge, overwrite, cancel.
- Atomic uploads: a temp file, then a rename only if the server copy is still the one that was checked.
- Sync Folder, Download Folder, Upload File and Download File.
- A watcher for open files and a Remote Explorer view.
- Host key check on first connection, and password storage in VS Code secret storage.
- FTP and FTPS (`"protocol": "ftp"`). FTPS (explicit TLS) is the default and its certificate is remembered on first connection like an SSH host key; `"secure": false` allows plain FTP with a warning.
