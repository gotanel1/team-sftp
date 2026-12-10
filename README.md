# Team SFTP

SFTP and FTP/FTPS upload and download for teams that edit files on the same server. Before every upload, Team SFTP checks whether a teammate changed the file since you last synced it. If they did, it stops and lets you compare, merge, overwrite or cancel, so nobody's work is lost by accident.

> The extension's messages are in Thai.

## Features

- **Upload on save, with a conflict check.** If the server copy changed since your last sync, you get a warning that names who changed it and when, for example *"index.php ถูกแก้บนเซิร์ฟเวอร์โดย Somchai เมื่อ 10 นาทีก่อน"*.
- **Resolve conflicts:**
  - **Diff:** compare the server copy (opened read-only) with yours.
  - **Merge:** a 3-way merge of your copy, the teammate's copy and the last synced version (or a 2-way merge marking only differing sections when no sync base exists). If no lines clash, the result is uploaded at once. If lines clash, Git-style markers are inserted and the file stays flagged in the status bar until you remove them.
  - **Overwrite:** asks you to confirm first.
  - **Cancel:** nothing is uploaded, and ⚠ stays in the status bar until you resolve it.
- **Safe uploads.** Files are uploaded to a temporary name and renamed into place only if the server copy is still the one that was checked. Over SFTP, existing Linux file permissions are preserved on upload and operations are serialized on one connection for disconnect safety.
- **Sync Folder.** Compares the whole project with the server, shows a summary (upload / download / conflict) before it starts, and handles conflicts one by one. Deletions are listed but never synced.
- **Download Folder.** Use it once when you start, so every file has a sync base. Bulk operations (Upload, Sync Folder and Download Folder) can be cancelled from the progress notification.
- **Watcher.** Checks open editor tabs (`stat` first to avoid extra traffic) and notifies you if a file changes on the server.
- **Remote Explorer.** Browse the server from the **Team SFTP** icon in the Activity Bar, like the old SFTP extension. Click a file to open it.
- **Search.** The 🔍 button in the Remote Explorer searches file names across the whole server and opens the file you pick. The search box opens at once and fills in while folders are read (shallow folders first), and the title shows which folder is being read, so you can see what to add to `ignore`. The list is saved for this workspace, so later searches are instant; pick **โหลดรายการไฟล์ใหม่** at the top to read it again.
- **Right-click Upload / Download.** Right-click files or folders in the Explorer or the Remote Explorer (multi-select works). Uploads save unsaved editors first and go through the conflict check; a folder download asks first and skips files you haven't saved.
- **Status bar.** Shows when you're offline, have conflicts, files changed on the server, or saves that didn't upload. Click it to resolve conflicts, retry failed uploads, or act on files changed on the server.

## Requirements

- An SFTP server you can reach over SSH, or an FTP server (FTPS recommended, see [FTP and FTPS](#ftp-and-ftps)).
- **Every teammate needs Team SFTP.** It records who uploaded each file in a `.sftp-meta/` folder under `remotePath`. Uploads made with other tools are still detected as conflicts, but the editor's name is shown as unknown.

## Getting started

1. Run **Team SFTP: Config** from the Command Palette. It creates `.vscode/sftp.json`:

   ```json
   {
     "host": "example.com",
     "port": 22,
     "username": "user",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "remotePath": "/var/www/html",
     "uploadOnSave": true,
     "ignore": ["node_modules"]
   }
   ```

2. Run **Team SFTP: Download Folder** once to create the sync base for every file.
3. Edit and save as usual.

### Settings in `sftp.json`

| Key | Required | Default | Meaning |
|---|---|---|---|
| `host` | yes | | Server name or IP |
| `username` | yes | | SSH or FTP user |
| `remotePath` | yes | | Folder on the server that matches the workspace root |
| `protocol` | | `"sftp"` | `"sftp"` or `"ftp"` |
| `port` | | `22` (sftp), `21` (ftp) | Server port |
| `secure` | | `true` | FTP only. `true` = FTPS (explicit TLS, `AUTH TLS`). `false` = plain FTP, unencrypted |
| `privateKeyPath` | | | SFTP only. Path to your private key (`~` and paths relative to the workspace work). Leave it out to use a password |
| `uploadOnSave` | | `true` | Upload when you save |
| `ignore` | | | Extra names or globs to skip, e.g. `node_modules`, `*.log`, `dist/`, or leading-slash root patterns like `/vendor`. `.vscode`, `.git` and `.sftp-meta` are always skipped |
| `user` | | `git config user.name` | The name teammates see in conflict messages |

Passwords are never stored in `sftp.json`. If you don't set `privateKeyPath`, Team SFTP asks once and keeps the password in VS Code's secret storage. Other keys, such as `name`, `useTempFile` or `openSsh` from other SFTP extensions, are ignored, so an existing `sftp.json` usually works as is.

### FTP and FTPS

Set `"protocol": "ftp"`. Team SFTP then uses FTPS (FTP over TLS, `AUTH TLS` on port 21) by default:

```json
{
  "host": "203.0.113.10",
  "protocol": "ftp",
  "port": 21,
  "username": "user",
  "remotePath": "/httpdocs",
  "uploadOnSave": false
}
```

Conflict checks, safe uploads and `.sftp-meta` work the same as over SFTP. If the server has no TLS, connecting fails with a hint; only then set `"secure": false`, and Team SFTP warns that the password and files travel unencrypted.

## Commands

| Command | What it does |
|---|---|
| Team SFTP: Config | Create or open `.vscode/sftp.json` |
| Team SFTP: Upload | Upload the current file, or the files and folders you right-clicked, with the conflict check |
| Team SFTP: Download | Download the current file, or the files and folders you right-clicked (asks first if you have work that isn't uploaded) |
| Team SFTP: Search Remote Files | Search file names on the server and open the one you pick (also the 🔍 button in the Remote Explorer) |
| Team SFTP: Sync Folder | Two-way sync of the whole project |
| Team SFTP: Download Folder | Download every file and create sync bases |
| Team SFTP: Resolve Conflicts | Go through files with conflicts, failed uploads, or server changes |
| Team SFTP: Forget Host Key | Forget saved server fingerprints (SSH host keys and FTPS certificates) — pick a specific server or forget all |
| Team SFTP: Forget Password | Clear the saved password for the current workspace from VS Code secret storage |

## Security

- On the first connection Team SFTP remembers the server's host key. If it changes later, Team SFTP refuses to connect, because someone may be intercepting the connection. If you changed servers on purpose, run **Forget Host Key**.
- FTPS works the same way: many FTP servers use a self-signed certificate or one issued for another name, so Team SFTP doesn't check it against certificate authorities. Instead it remembers the certificate's fingerprint on the first connection and refuses to connect (before sending the password) if it changes. Every data connection (file transfers and listings) must either resume that verified TLS session or present the same certificate, otherwise the transfer is aborted before any data is used. **Forget Host Key** clears these too.
- Plain FTP (`"secure": false`) sends the password and every file unencrypted. Use it only when the server can't do FTPS or SFTP.
- Passwords go to VS Code secret storage, never to files. `sftp.json` refuses a `password` key. Run **Forget Password** to clear the saved password for the current workspace.
- **Protecting `.sftp-meta/` in webroots:** Team SFTP automatically writes an Apache `.htaccess` deny file inside `.sftp-meta/` to block HTTP access. On Nginx servers, add `location ~ /\.sftp-meta { deny all; }` to prevent public access.
- File names that come from the server are checked, so they can't write outside your workspace.

## Known limitations

- There is no file locking. If two people upload the same file within a few milliseconds of each other, the second upload can still win. You'll see it later, because `.sftp-meta` and the watcher show who changed the file.
- Only the first workspace folder is used.
- `sftp.json` can't contain comments.
- Private keys with a passphrase and ssh-agent aren't supported yet.
- The list of conflicts and failed uploads is lost when VS Code closes. The next save checks the file again, so nothing is overwritten.
- Uploading to a symlinked file replaces the link with a regular file.
- On Windows, server files whose names differ only in letter case map to the same local file.
- FTPS means explicit TLS (`AUTH TLS`). Implicit FTPS (usually port 990) isn't supported.
- Operations are serialized on a single connection for disconnect safety (both SFTP and FTP), so large Sync Folder and Download Folder runs proceed one request at a time—and are slower over FTP/FTPS because each transfer opens a data connection.

## License

MIT. Bundled third-party packages are listed in `THIRD-PARTY-NOTICES.md`.
