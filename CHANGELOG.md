# Changelog

## Unreleased

- **Fixed: uploading an empty file over FTPS sometimes failed** with `SSL alert number 50`, mostly on a busy computer or a fast connection. Files with content were not affected.
- Updated `minimatch`, which reads your `ignore` patterns, to a version without a known slowdown on crafted patterns.

## 0.5.0

- **Private keys with a passphrase work.** Team SFTP asks for the passphrase once and keeps it in VS Code's secret storage. **Forget Password** clears it.
- **ssh-agent works.** Set `"agent": true` to use the keys in your running agent (OpenSSH on Windows, macOS and Linux), or give a socket path or `"pageant"`.
- **Two-factor login (2FA) works over SFTP.** When the server asks for a code, a box shows its question. Codes are never saved. After a 2FA login the connection stays open while idle, and background checks never open a prompt by themselves.
- **The first connection to a server now asks you to confirm its fingerprint**, shown in the same form as `ssh` and `ssh-keygen -lf`. Before, it was trusted silently. No password is sent until you confirm. Servers you already use are not asked again.
- **Security: temporary upload files are no longer readable from the web on Apache.** While a file is uploading (or if the connection drops midway) its temporary copy now has a name starting with `.ht`, which Apache refuses to serve by default. Before, a half-finished `config.php` could be opened in a browser as plain text. For Nginx, see the README.
- Temporary files left behind by a dropped connection are removed on the next upload.
- Servers that take the password only as a question (`keyboard-interactive`) now work with your saved password.

## 0.4.9

- **Remote Explorer now shows one folder at a time instead of a tree.** Click a folder to go inside and **..** to go back up.
- **Filter finds files and folders in the open folder only.** It no longer reads the whole project: each folder is listed once when you open it, and typing only narrows that list, so searching adds no load on the server. The progress, pause and continue controls for reading the file list are gone, and lists saved by earlier versions are removed.
- **Pasted paths open with Enter.** Paste a path or site URL and press Enter to open that file, wherever it is in the project. End the path with `/` to open a folder.
- Reconnecting or switching profile keeps the folder you have open.

## 0.4.8

- **Fixed: diffs of Thai files that aren't UTF-8 (TIS-620 / Windows-874) showed `�` instead of text.** Every diff view now shows both sides as readable Thai. If VS Code is set to open the file with another encoding (`files.encoding`), the server side uses that encoding too. If it isn't set, your side is shown read-only, because saving such a file from an editor that reads it as UTF-8 would damage it.

## 0.4.7

- **Security (FTPS): data connections are now really checked against the remembered certificate.** The check ran before the TLS handshake had finished and looked at the previous session's certificate, so someone intercepting the connection could read uploads or replace downloads. It now runs after the handshake, before any data is sent or used. SFTP was not affected.
- **Fixed: empty files could not be uploaded over FTPS.**
- **Fixed: Merge damaged files that aren't UTF-8** (such as TIS-620 / Windows-874) and uploaded the result. Merge now keeps every byte. If your copy and the server copy use different encodings, Merge stops and explains instead of mixing them.
- **Fixed: Overwrite could replace a newer version you were never shown.** If a teammate uploads again while the dialog is open, nothing is overwritten and you are asked again with the new version. **Restore to server** has the same protection, and stops if it can't back up the current server copy first.
- **Fixed: incomplete downloads were accepted** unless they were completely empty. The size is now checked, so a half-downloaded file never replaces your local copy.
- **Fixed: transfers longer than 5 minutes always failed** and blocked the queue while retrying. The limit now applies to time without progress, so large files on slow connections finish.
- **Fixed: large folders timed out on FTP servers without `MLSD`.**
- **Fixed: Upload Changed Files missed committed edits** when another file was still uncommitted. It now always compares against your sync bases. In a Git repository, files that were never synced and aren't in `git status` are listed but not ticked.
- **Fixed: uploading an unchanged file replaced the author's name with yours.** Files that already match the server are no longer uploaded again.
- **Fixed: commands failed with "command not found" when no folder was open.** They now offer to open one.

## 0.4.6

- **Fixed: an upload could overwrite a teammate's change made in the same second.** SFTP/FTP report file times in whole seconds, so a same-size edit within that second looked unchanged. For files up to 1 MB, Team SFTP now reads the server copy right before replacing it and compares the content; if it differs you get the usual conflict instead of a silent overwrite. This costs one extra download per upload of such files. Larger files keep the time-and-size check.
- **Fixed: a pasted URL with `%5C` (`\`) in the Filter box could slip `..\` past the path check.** It was still blocked before reaching the server; now it is rejected up front.
- **Fixed: `teamSftp.openRemote` showed a raw Node.js error** when another extension or keybinding called it without a file path. It now does nothing.

## 0.4.5

- **Filter by pasted path.** The Filter box accepts paths like `products/acrylic/index.php`, `/products/...`, the full server path, a site URL, or a local path. A path not yet in the saved file list (list paused at its limit, or file added later) is checked on the server directly and still shown in Remote Explorer.

## 0.4.4

- **New extension logo** for the Marketplace and the Extensions view.
- **Sidebar Search is now a Filter for Remote Explorer.** Typing in the box above **Remote Explorer** (renamed from **Search** to **Filter**) narrows Remote Explorer itself to the matching files, shown inside their folders with every folder expanded, instead of listing results in a separate flat list. Clearing the box restores the full tree, and Enter opens the file when exactly one matches. Filtering uses the cached remote file list, so it makes no extra server calls.
- **Fixed: Download Folder could overwrite unsent local work.** Files edited locally since the last sync, or saved while an upload failed (e.g. offline), are now skipped and listed instead of being overwritten by the server copy. Files with no sync base are still overwritten as the confirmation dialog warns.

## 0.4.3

- **Left-sidebar Search panel.** Moved Remote Search from the top QuickPick popup into a persistent **Search** panel directly above **Remote Explorer** in the Team SFTP sidebar (`teamSftp.searchView`), with live filtering, folder-scope badge (via **Search in Folder**), Stop/Reload/Continue controls, keyboard navigation, and workspace cache support.
- **Clear download progress & completion feedback.** Single-file downloads now show a VS Code progress notification while downloading and a completion notification + status bar confirmation when finished; folder downloads now also report completion and cancellation summaries with accurate downloaded file counts.

## 0.4.2

- **Fixed (Windows): local file disappearing on Download / Restore.** Replaced `vscode.workspace.fs.rename(..., { overwrite: true })` (which unlinks the target file before renaming on Windows) with native `fs.rename` + retry on transient `EPERM`/`EBUSY`/`EACCES` locks and safe in-place write fallback, ensuring the local file is never deleted if a lock occurs. Added the same Windows lock retry to `BaseStore` and `BackupStore`, and added a truncated 0-byte download guard in `FtpRemote.get` and `fetchRemote`.
- **Fixed: uploads and downloads spinning indefinitely on high-latency / NAT-dropped connections.**
  - Added SSH keepalive (`15s × 3`), hard watchdog timeouts across SFTP and FTP/FTPS (covering `connect`, FTPS `useTLS`, FTPS data-socket TLS handshakes, operations, and transfers), proactive 90-second idle reconnect, and instant 0ms reconnect when a reused connection drops.
  - Added FTP codes `425` (data connection / TLS session resumption expired) and `426` (aborted transfer) to retryable connection errors so stale FTPS sessions automatically drop and reconnect cleanly.
- **Fixed: background scans & watcher blocking transfers.**
  - `Watcher` now stops its polling cycle immediately on the first connection/timeout error instead of probing every remaining open tab and blocking Upload/Download behind timeouts.
  - Clicking **Cancel** during `Sync Folder`, `Download Folder`, or `Upload Changed Files` now aborts `walkRemote`, `walkLocal`, `buildPlan`, and `findLocalChanged` immediately instead of continuing in the background.
  - Removed unnecessary Remote Explorer `tree.refresh()` after single-file/folder downloads.
- **Improved UX & Windows reliability.** Added status bar progress spinners for single-file uploads/downloads and completion feedback on download, added **Team SFTP: Reconnect** to force-reset connections anytime, and made `isDirty` / config-save URI matching case-insensitive on Windows.

## 0.4.0

- **Separate config file (`.vscode/team-sftp.json`) with full JSONC template.** Team SFTP now uses `.vscode/team-sftp.json` exclusively instead of `.vscode/sftp.json`, so it can coexist cleanly with other SFTP extensions without collisions. `.vscode/team-sftp.json` supports JSONC (`//`, `/* */` comments, trailing commas), is automatically opened in VS Code's `jsonc` mode, and **Team SFTP: Config** generates a complete starter template listing all supported options and a commented multi-profile example.
- **Multiple Profiles & Production Safety Guard.** Define multiple environments (`staging`, `production`, etc.) under `profiles` with optional `defaultProfile`, switch via the status bar or **Team SFTP: Switch Profile**, highlight production profiles in red (`danger`, enabled automatically for `prod`/`production` names), and require confirmation before uploading with `"confirmUpload": true` (once per batch for multi-file uploads and Sync Folder).
- **Team SFTP: Diff with Remote.** Open a read-only diff comparing your local file against the server copy anytime from the Explorer, Editor, Remote Explorer, or Command Palette.
- **Team SFTP: Upload Changed Files.** Detect modified/new local files via Git status (including nested subdirectories of a Git repo) or local sync bases—without scanning the remote server—and upload selected files through the conflict check.
- **Auto-Backup & Quick Rollback.** Automatically snapshots up to 10 previous server versions per file (atomic, deduplicated, sha1-verified) before uploads and overwrites. Use **Team SFTP: Restore Previous Server Version** to diff and restore locally or directly back to the server.
- **Output Channel, Test Connection & Copy Remote Path.** Added the **Team SFTP** Output Channel (**Team SFTP: Show Output Log**) with timestamped transfer/latency logs, **Team SFTP: Test Connection** to check connectivity and RTT, and **Team SFTP: Copy Remote Path** in Remote Explorer.
- **Faster, server-safe Remote Search.** Added **Team SFTP: Search in Folder** (right-click folders in Explorer or Remote Explorer, or enter a folder path), skipped per-file `SIZE`/`MDTM` and redundant subfolder `CWD` calls on FTP/FTPS during search and browsing, and added an automatic safety pause at 5,000 files or 500 folders with a one-click **ค้นหาต่อ** resume button and cache size cap.

## 0.3.0

- **Team SFTP: Forget Password.** New command to clear the saved password for the current workspace from VS Code secret storage.
- **Scoped Forget Host Key.** Pick a specific server fingerprint to forget (with the current workspace highlighted) or forget all saved keys at once.
- **Cancellable bulk operations & resilient folder walks.** Upload, Sync Folder and Download Folder can now be cancelled from the progress notification, skip unreadable remote subdirectories instead of aborting, report deleted-only sync results, and skip empty download confirmations.
- **Read-only diff & smarter 2-way merge.** Conflict diffs open the server copy read-only without leaving temp files on disk. Merging without a sync base now conflicts only differing sections instead of wrapping the whole file, and files with unresolved conflict markers stay flagged in the status bar until fixed.
- **Lighter Watcher & full Status Bar resolution.** The watcher now checks only open editor tabs (`stat` first, avoiding extra reads and FTP data connections). Clicking the status bar (or running **Resolve Conflicts**) also handles files changed on the server, and dismissing a watcher alert clears its badge.
- **Leading-slash `ignore` patterns.** Root-anchored patterns like `/vendor` match only from the workspace root.
- **Welcome view & quieter inactive workspaces.** Remote Explorer shows a setup button when `.vscode/sftp.json` is missing, tracks config changes live, and never prompts for a password on save when `sftp.json` is absent, `uploadOnSave` is `false`, or a file is ignored.
- **Security:** Automatically writes an Apache `.htaccess` deny file inside `.sftp-meta/` to block webroot access (on Nginx, add `location ~ /\.sftp-meta { deny all; }`). Hardened SSH host-key and FTPS control/data certificate pinning to reject missing fingerprints and inspect already-connected TLS sockets.
- **Fixed:** SFTP uploads now preserve existing Linux file permissions (e.g. `0755`, `0600`), handle new files on servers without `posix-rename`, and serialize operations on one connection so disconnects never hang pending work or reconnect after close.
- **Fixed:** Eliminated deadlocks when resolving conflicts, downloading, or saving while a conflict notification is open; suppressed duplicate prompts for the same file; and corrected confirmation wording for deleted-file conflicts.
- **Fixed:** Remote Explorer errors (wrong password, host-key mismatch, TLS failure, wrong port) now show guided messages and clear stale passwords; right-click Upload saves dirty editors first and reports missing local files clearly; opening non-text files from Remote Explorer uses VS Code's default viewer.
- **Fixed:** FTP/FTPS servers that reject `MLST` or return incomplete facts fall back cleanly to `SIZE`/`MDTM`; local sync bases are written atomically and hash-verified before merges.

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
