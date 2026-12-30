# Security

## Reporting a problem

Please report security problems privately through [GitHub's private vulnerability reporting](https://github.com/gotanel1/team-sftp/security/advisories/new), not in a public issue. Fixes go into the newest release only.

## What the extension does with your data

- **It talks only to the server you configure.** No telemetry, no account, no other network requests.
- **Passwords and key passphrases** are kept in VS Code's secret storage. `team-sftp.json` refuses them. 2FA codes are never saved.
- **Server identity** (SSH host key or FTPS certificate) is confirmed by you on the first connection, before any password is sent. If it changes later, the connection is refused.
- **Previous versions of your files** are kept unencrypted in VS Code's workspace storage on your computer, so they can be compared, merged and restored.
- **On the server** it writes your files, short-lived temporary files, and a `.sftp-meta/` folder with who uploaded each file and when.

See [Security in the README](README.md#security) for details, including what to add on Nginx.

The private keys in `test/smoke/certs` are self-signed and used only by the tests.
