# Contributing

Bug reports and pull requests are welcome, in Thai or English. For anything larger than a fix, please open an issue first.

## Set up

You need Node.js 22 or newer, and Docker for the server tests.

```sh
npm ci
npm run build
```

Press <kbd>F5</kbd> in VS Code to try the extension in a second window.

## Tests

| Command | What it checks | Needs |
|---|---|---|
| `npm run typecheck` | Types | |
| `npm test` | Unit tests. Run them on their own: some are timing-sensitive | |
| `npm run test:integration` | Real SFTP (OpenSSH) and FTPS (ProFTPD) servers. Set `SFTP_TEST=1` | Test servers |
| `npm run test:smoke` | The extension inside a real VS Code | Test servers |

Start the test servers with `scripts/test-server.ps1` (PowerShell and Docker). On Linux or macOS, create the test key first: `mkdir -p test/smoke/.key && ssh-keygen -t ed25519 -N '' -f test/smoke/.key/id`.

A fix or feature needs a test that fails without it. Never skip the smoke test for connection changes: VS Code's TLS library behaves differently from Node's.

## Release

1. Set the version in `package.json` and `package-lock.json`, and add its section to `CHANGELOG.md`.
2. If bundled dependencies changed, update `THIRD-PARTY-NOTICES.md`.
3. Push a tag such as `v0.5.1`. GitHub runs every test and publishes a release with the `.vsix`.
4. Upload that `.vsix` to the VS Code Marketplace by hand.
