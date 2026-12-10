$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$keyDir = Join-Path $root 'test\smoke\.key'
if (-not (Test-Path (Join-Path $keyDir 'id'))) {
  New-Item -ItemType Directory -Force $keyDir | Out-Null
  ssh-keygen -t ed25519 -N '""' -q -f (Join-Path $keyDir 'id')
}
if (docker ps -aq -f name=team-sftp-test) { docker rm -f team-sftp-test | Out-Null }
docker run -d --name team-sftp-test -p 2222:22 `
  -v "$(Join-Path $keyDir 'id.pub'):/home/tester/.ssh/keys/id.pub:ro" `
  atmoz/sftp tester:secret:::upload | Out-Null
Start-Sleep -Seconds 3
Write-Output 'SFTP test server: 127.0.0.1:2222 user=tester password=secret root=/upload'

# FTP/FTPS: ProFTPD แบบเดียวกับเซิร์ฟเวอร์จริง สร้างจาก test/ftp
docker build -q -t team-sftp-ftp-test (Join-Path $root 'test\ftp') | Out-Null
if (docker ps -aq -f name=team-sftp-ftp-test) { docker rm -f team-sftp-ftp-test | Out-Null }
docker run -d --name team-sftp-ftp-test -p 2121:21 -p 30000-30009:30000-30009 team-sftp-ftp-test | Out-Null
Start-Sleep -Seconds 2
Write-Output 'FTP test server:  127.0.0.1:2121 (explicit FTPS, self-signed) user=tester password=secret root=/upload'
