# Team SFTP

[![CI](https://github.com/gotanel1/team-sftp/actions/workflows/ci.yml/badge.svg)](https://github.com/gotanel1/team-sftp/actions/workflows/ci.yml)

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
- **Remote Explorer.** Browse the server from the **Team SFTP** icon in the Activity Bar, one folder at a time: click a folder to go inside, **..** to go back up, and a file to open it.
- **Filter.** A **Filter** box sits directly above **Remote Explorer** in the Team SFTP sidebar on the left (also focused by the 🔍 button). It finds files and folders by name **in the folder that is open**, not in its subfolders. It only narrows the list already on screen, so typing never adds load on the server. The open folder is shown under the box; press **×** there to go back to the top. Press Enter when one match is left to open it. To jump straight to a file elsewhere, paste its path and press Enter: `products/acrylic/index.php`, `/products/...`, the full server path, a site URL, or a local path from **Copy Path**. End a path with `/` to open a folder. The reload button next to the box reads the open folder again.
- **Right-click Upload / Download.** Right-click files or folders in the Explorer or the Remote Explorer (multi-select works). Uploads save unsaved editors first and go through the conflict check; a folder download asks first and skips files you haven't saved.
- **Diff with Remote.** Right-click any file in the Explorer, Editor, or Remote Explorer (or run **Team SFTP: Diff with Remote**) to compare your local copy against the live server file (read-only). If your project uses TIS-620 / Windows-874 files, set `"files.encoding": "windows874"` in the workspace settings so VS Code opens and saves them correctly; without it, diffs still show readable Thai but your side is read-only too.
- **Upload Changed Files.** Quickly find files you changed locally by comparing them against your sync bases (without walking the remote server), so edits you already committed are found too. Review them in a multi-select picker and upload only the ones you choose. In a Git repository, files that were never synced and aren't in `git status` are listed but not ticked.
- **Local Auto-Backup & Restore.** Automatically saves up to 10 previous server versions locally per file before uploads and overwrites. Run **Team SFTP: Restore Previous Server Version** (or right-click a file) to preview a diff, restore to your workspace only, or restore directly to the server (backing up the current remote copy first).
- **Multiple Profiles & Production Guard.** Configure multiple server profiles (such as `staging` and `production`) in `.vscode/team-sftp.json` and switch from the status bar or **Team SFTP: Switch Profile**. Production profiles (`prod` / `production` or `"danger": true`) highlight the status bar in red, and `"confirmUpload": true` requires confirmation before uploading (once per batch for multi-file uploads and Sync Folder).
- **Output Channel & Connection Test.** Every transfer, conflict, profile switch, and error is logged with timestamps in the **Team SFTP** Output Channel (**Team SFTP: Show Output Log**). Use **Team SFTP: Test Connection** to measure server latency and verify access, and **Team SFTP: Copy Remote Path** in the Remote Explorer to copy full server paths.
- **Status bar.** Shows when you're offline, have conflicts, files changed on the server, or saves that didn't upload—plus a profile switcher item when multiple profiles are configured. Click the main status item to resolve conflicts, retry failed uploads, or act on files changed on the server.

## Requirements

- An SFTP server you can reach over SSH, or an FTP server (FTPS recommended, see [FTP and FTPS](#ftp-and-ftps)).
- **Every teammate needs Team SFTP.** It records who uploaded each file in a `.sftp-meta/` folder under `remotePath`. Uploads made with other tools are still detected as conflicts, but the editor's name is shown as unknown.

## Getting started

Install **Team SFTP** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=gotanel1.team-sftp), or download the `.vsix` from [Releases](https://github.com/gotanel1/team-sftp/releases) and run **Extensions: Install from VSIX...**.

1. Run **Team SFTP: Config** from the Command Palette. It creates `.vscode/team-sftp.json` with a full commented starter template covering all supported options (including a commented multi-profile example):

   ```jsonc
   {
     "protocol": "sftp",
     "secure": true,
     "host": "example.com",
     "port": 22,
     "username": "user",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "remotePath": "/var/www/html",
     "uploadOnSave": true,
     "confirmUpload": false,
     "danger": false,
     "ignore": ["node_modules", "/vendor", "/uploads", "/cache"]
   }
   ```

2. Run **Team SFTP: Download Folder** once to create the sync base for every file.
3. Edit and save as usual.

### Settings in `team-sftp.json`

| Key | Required | Default | Meaning |
|---|---|---|---|
| `host` | yes | | Server name or IP |
| `username` | yes | | SSH or FTP user |
| `remotePath` | yes | | Folder on the server that matches the workspace root |
| `protocol` | | `"sftp"` | `"sftp"` or `"ftp"` |
| `port` | | `22` (sftp), `21` (ftp) | Server port |
| `secure` | | `true` | FTP only. `true` = FTPS (explicit TLS, `AUTH TLS`). `false` = plain FTP, unencrypted |
| `privateKeyPath` | | | SFTP only. Path to your private key (`~` and paths relative to the workspace work). Leave it out to use a password. If the key has a passphrase, Team SFTP asks once and keeps it in VS Code's secret storage |
| `agent` | | `false` | SFTP only. `true` = use the keys in your running ssh-agent (`SSH_AUTH_SOCK`, or the OpenSSH agent service on Windows). Or give a socket/pipe path, or `"pageant"` |
| `uploadOnSave` | | `true` | Upload when you save |
| `ignore` | | | Extra names or globs to skip, e.g. `node_modules`, `*.log`, `dist/`, or leading-slash root patterns like `/vendor`. `.vscode`, `.git` and `.sftp-meta` are always skipped |
| `user` | | `git config user.name` | The name teammates see in conflict messages |
| `confirmUpload` | | `false` | Ask for confirmation before uploading files (shown once per batch for multi-file uploads and Sync Folder) |
| `danger` | | `true` for `prod`/`production` profiles, else `false` | Highlights the status bar in red with a `⚠ PRODUCTION` warning |
| `profiles` | | | Optional map of named server profiles (e.g. `staging`, `production`) inheriting top-level settings and overriding per environment (`ignore` lists are combined) |
| `defaultProfile` | | First profile in `profiles` | Default profile name used when `profiles` is defined |

`.vscode/team-sftp.json` supports JSONC (`//` line comments, `/* ... */` block comments, and trailing commas). Passwords are never stored in `team-sftp.json` (neither at top level nor inside any profile). If you set neither `privateKeyPath` nor `agent`, Team SFTP asks once and keeps the password in VS Code's secret storage. Team SFTP uses `.vscode/team-sftp.json` (separate from `.vscode/sftp.json`) so it never collides with other SFTP extensions. Other keys, such as `name`, `useTempFile` or `openSsh`, are still ignored if you copy settings over from an existing `sftp.json` (just omit `password`).

### Multiple Profiles (JSONC)

Define shared defaults at the top level and environment overrides inside `"profiles"`:

```jsonc
{
  // Shared defaults inherited by every profile
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "ignore": ["node_modules", "*.log"],
  "defaultProfile": "staging",
  "profiles": {
    "staging": {
      "host": "staging.example.com",
      "remotePath": "/var/www/staging",
      "uploadOnSave": true,
    },
    "production": {
      "host": "prod.example.com",
      "remotePath": "/var/www/html",
      "uploadOnSave": false,
      "confirmUpload": true, // Prompts before every upload / batch
      "danger": true,        // Red status bar warning (auto-enabled for prod/production)
    },
  },
}
```

Click the profile item in the status bar or run **Team SFTP: Switch Profile** to switch between environments. Each profile keeps its own sync bases and local backups.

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
| Team SFTP: Config | Create or open `.vscode/team-sftp.json` |
| Team SFTP: Upload | Upload the current file, or the files and folders you right-clicked, with the conflict check |
| Team SFTP: Download | Download the current file, or the files and folders you right-clicked (asks first if you have work that isn't uploaded) |
| Team SFTP: Diff with Remote | Compare the active or selected file with the current version on the server (read-only) |
| Team SFTP: Upload Changed Files | Detect locally changed files (committed or not) and upload selected ones |
| Team SFTP: Restore Previous Server Version | Browse local auto-backups, diff against your workspace, and restore locally or to the server |
| Team SFTP: Switch Profile | Switch the active server profile defined in `.vscode/team-sftp.json` |
| Team SFTP: Show Output Log | Open the **Team SFTP** Output Channel with timestamped transfer logs |
| Team SFTP: Copy Remote Path | Copy the full remote path of an item in the Remote Explorer (or active file) to the clipboard |
| Team SFTP: Test Connection | Verify server connectivity, measure latency, and log connection diagnostics |
| Team SFTP: Reconnect | Force-close the current SFTP/FTP connection and reconnect cleanly on the next action |
| Team SFTP: Search Remote Files | Focus the **Filter** box in the Team SFTP sidebar to find files and folders in the folder open in Remote Explorer (also the 🔍 button in Remote Explorer) |
| Team SFTP: Search in Folder | Open a specific folder in Remote Explorer and focus the **Filter** box (right-click a folder in Explorer or Remote Explorer, or enter a folder path) |
| Team SFTP: Sync Folder | Two-way sync of the whole project |
| Team SFTP: Download Folder | Download every file and create sync bases |
| Team SFTP: Resolve Conflicts | Go through files with conflicts, failed uploads, or server changes |
| Team SFTP: Forget Host Key | Forget saved server fingerprints (SSH host keys and FTPS certificates) — pick a specific server or forget all |
| Team SFTP: Forget Password | Clear the saved password and key passphrase for the current workspace from VS Code secret storage |

## Security

- On the first connection Team SFTP shows the server's fingerprint and asks you to confirm it before any password is sent. Compare it with the one from your host or server admin (on the server: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). It is then remembered. If it changes later, Team SFTP refuses to connect, because someone may be intercepting the connection. If you changed servers on purpose, run **Forget Host Key**.
- FTPS works the same way: many FTP servers use a self-signed certificate or one issued for another name, so Team SFTP doesn't check it against certificate authorities. Instead it asks you to confirm the certificate's fingerprint on the first connection, remembers it, and refuses to connect (before sending the password) if it changes. Every data connection (file transfers and listings) must either resume that verified TLS session or present the same certificate, otherwise the transfer is aborted before any data is used. **Forget Host Key** clears these too.
- Plain FTP (`"secure": false`) sends the password and every file unencrypted. Use it only when the server can't do FTPS or SFTP.
- Passwords and key passphrases go to VS Code secret storage, never to files. `team-sftp.json` refuses `password` and `passphrase` keys. Run **Forget Password** to clear them for the current workspace. 2FA codes are never saved.
- **Temporary files in webroots:** uploads are written next to the target as `.ht-<name>.<random>.sftp-tmp` and then renamed. Apache refuses to serve names starting with `.ht` by default. Nginx doesn't, so add `location ~ /\.ht { deny all; }`. If the server doesn't allow such names, Team SFTP falls back to `<name>.<random>.sftp-tmp`.
- **Protecting `.sftp-meta/` in webroots:** Team SFTP automatically writes an Apache `.htaccess` deny file inside `.sftp-meta/` to block HTTP access. On Nginx servers, add `location ~ /\.sftp-meta { deny all; }` to prevent public access.
- File names that come from the server are checked, so they can't write outside your workspace.

## Known limitations

- There is no file locking. If two people upload the same file within a few milliseconds of each other, the second upload can still win. You'll see it later, because `.sftp-meta` and the watcher show who changed the file.
- Only the first workspace folder is used.
- The list of conflicts and failed uploads is lost when VS Code closes. The next save checks the file again, so nothing is overwritten.
- Uploading to a symlinked file replaces the link with a regular file.
- On Windows, server files whose names differ only in letter case map to the same local file.
- FTPS means explicit TLS (`AUTH TLS`). Implicit FTPS (usually port 990) isn't supported.
- Operations are serialized on a single connection for disconnect safety (both SFTP and FTP), so large Sync Folder and Download Folder runs proceed one request at a time—and are slower over FTP/FTPS because each transfer opens a data connection.

## Contributing

Bug reports and pull requests are welcome, in Thai or English. See [CONTRIBUTING.md](CONTRIBUTING.md) for the build and tests, and [SECURITY.md](SECURITY.md) to report a security problem privately.

## License

[MIT](LICENSE). Bundled third-party packages are listed in `THIRD-PARTY-NOTICES.md`.
