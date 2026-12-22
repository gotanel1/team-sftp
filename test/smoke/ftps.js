// FTPS ต้องทดสอบใน VS Code จริง: TLS ของ VS Code (BoringSSL) ทำงานต่างจาก Node ช่องโหว่ใน 0.4.6 จึงไม่เคยโผล่ในเทสต์ที่รันบน Node
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

// ใบรับรองปลอมสำหรับเทสต์เท่านั้น ไม่ได้ใช้กับเซิร์ฟเวอร์จริงที่ไหน
const pem = name => { const both = fs.readFileSync(path.join(__dirname, 'certs', `${name}.pem`)); return { key: both, cert: both }; };

/** เซิร์ฟเวอร์ FTPS จำลอง: control ใช้ใบรับรองจริง ส่วน data ใช้ใบที่กำหนด ('attacker' = มีคนดัก data connection) */
function fakeServer(dataCert) {
  const state = { received: 0 };
  const server = net.createServer(raw => {
    let control = raw;
    let data;
    const say = line => control.write(`${line}\r\n`);
    const onLine = async line => {
      const cmd = line.split(' ')[0].toUpperCase();
      if (cmd === 'AUTH') {
        say('234 ok');
        raw.removeAllListeners('data');
        control = new tls.TLSSocket(raw, { isServer: true, ...pem('server') });
        control.on('data', onData).on('error', () => {});
      } else if (cmd === 'EPSV') {
        const listener = tls.createServer(pem(dataCert)).on('tlsClientError', () => {});
        const socket = new Promise(r => listener.once('secureConnection', s => r(s.on('error', () => {}))));
        data = { listener, socket };
        listener.listen(0, '127.0.0.1', () => say(`229 ok (|||${listener.address().port}|)`));
      } else if (cmd === 'RETR') {
        say('150 go');
        (await data.socket).end('EVIL');
        data.listener.close();
        say('226 done');
      } else if (cmd === 'STOR') {
        say('150 go');
        const s = await data.socket;
        s.on('data', b => { state.received += b.length; });
        s.on('close', () => { data.listener.close(); say('226 done'); });
      } else {
        say({ USER: '331 password', PASS: '230 ok', FEAT: '211 none', SIZE: '213 4', MDTM: '213 20260101000000' }[cmd] ?? '200 ok');
      }
    };
    const onData = buf => buf.toString().split('\r\n').filter(Boolean).forEach(onLine);
    raw.on('data', onData).on('error', () => {});
    say('220 hi');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}

const connect = (FtpRemote, port, root) => {
  let pinned;
  return new FtpRemote({ host: '127.0.0.1', port, username: 'tester', password: 'secret', secure: true, certVerifier: fp => (pinned ??= fp) === fp }, root);
};

exports.run = async FtpRemote => {
  const upload = r => r.putAtomic('x', Buffer.from('SECRET'), async () => {});
  for (const cert of ['server', 'attacker']) {
    const { server, state, port } = await fakeServer(cert);
    const r = connect(FtpRemote, port, '/');
    try {
      if (cert === 'server') { // ยืนยันก่อนว่าเซิร์ฟเวอร์จำลองใช้งานได้จริง ไม่งั้นการถูกปฏิเสธข้างล่างไม่มีความหมาย
        await upload(r);
        assert.strictEqual(state.received, 6);
        assert.strictEqual((await r.get('x')).toString(), 'EVIL');
      } else {
        await assert.rejects(upload(r), /Host denied/);
        await assert.rejects(r.get('x'), /Host denied/);
        assert.strictEqual(state.received, 0, 'data reached the attacker');
      }
    } finally {
      await r.end();
      server.close();
    }
  }
  console.log('smoke: FTPS data connection with another certificate is refused, 0 bytes leaked');

  const r = connect(FtpRemote, 2121, `/upload/smoke-${Date.now()}`);
  try {
    for (const [name, data] of [['text.txt', Buffer.from('hello')], ['empty.txt', Buffer.alloc(0)], ['big.bin', Buffer.alloc(3_000_000, 'team-sftp\n')]]) {
      await r.putAtomic(name, data, async () => {});
      assert.ok((await r.get(name)).equals(data), name);
    }
  } finally {
    await r.end();
  }
  console.log('smoke: FTPS upload and download (text, empty, 3 MB)');
};
