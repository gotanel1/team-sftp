const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

// ftps.js ใช้ FtpRemote ตรงๆ ใน VS Code (dist/extension.js export แค่ activate)
require('esbuild').buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/ftpRemote.ts')],
  outfile: path.resolve(__dirname, '../../.vscode-test/ftpRemote.mjs'),
  bundle: true, platform: 'node', format: 'esm', packages: 'external',
});

runTests({
  extensionDevelopmentPath: path.resolve(__dirname, '../..'),
  extensionTestsPath: path.resolve(__dirname, 'suite.js'),
  launchArgs: [path.resolve(__dirname, 'workspace'), '--disable-extensions'],
}).catch(e => { console.error(e); process.exit(1); });
