const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const args = process.argv.slice(2);
if (args[0] === 'auth') {
  console.log('已登录');
} else if (args[0] === 'model') {
  console.log(JSON.stringify({ result: { models: [{ id: 'doubao-test', name: 'Doubao test' }] } }));
} else if (args[0] === 'login') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xgent-doubao-qr-'));
  const file = path.join(dir, 'qrcode.png');
  fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6V9sAAAAASUVORK5CYII=', 'base64'));
  console.log('QR_IMAGE=' + file);
  setTimeout(() => { fs.rmSync(dir, { recursive: true }); process.exit(0); }, 2000);
} else if (args[0] === 'acp') {
  if (args[1] !== 'serve' || args.includes('--log-file') || args.includes('--add-dir')) process.exit(2);
  process.env.FAKE_AGY_REQUIRE_CLIENT_INFO = '1'; // 和真豆包 CLI 2.40 一样：握手不带 clientInfo.name 就拒绝
  require('./fake-agy.cjs');
} else process.exit(2);
