'use strict';
/* 注册验证码：本地假 SMTP 捕获真码，验 无码拒/错码拒/真码注册/重复发送限频/登录不受影响 */
const { spawn } = require('child_process');
const net = require('net');
let captured = '';
const smtp = net.createServer(sock => {
  let dataMode = false;
  sock.write('220 fake\r\n');
  sock.on('data', d => {
    const s = d.toString();
    if (dataMode) { captured += s; if (s.includes('\r\n.\r\n')) { dataMode = false; sock.write('250 queued\r\n'); } return; }
    for (const line of s.split('\r\n').filter(Boolean)) {
      if (/^(EHLO|HELO)/.test(line)) sock.write('250 fake\r\n');
      else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
      else if (/^(MAIL FROM|RCPT TO)/.test(line)) sock.write('250 ok\r\n');
      else if (line === 'DATA') { dataMode = true; sock.write('354 go\r\n'); }
      else if (line === 'QUIT') sock.write('221 bye\r\n');
      else sock.write('235 ok\r\n'); // base64 user/pass
    }
  });
});
const port = 3198, base = 'http://127.0.0.1:' + port;
let fails = 0;
function ok(name, cond) { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) fails++; }
async function call(method, path, body) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8000' },
    body: body ? JSON.stringify(body) : undefined });
  let d = null; try { d = JSON.parse(await r.text()); } catch (e) {}
  return { status: r.status, d };
}
(async () => {
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  const env = Object.assign({}, process.env, { PORT: String(port), ADMIN_TOKEN: 'test-admin',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_SECURE: '0' });
  for (const k of Object.keys(env)) if (/SUPABASE|APPWRITE|MAIL_PROVIDER/.test(k)) delete env[k];
  const srv = spawn('node', [__dirname + '/server.js'], { env, stdio: 'pipe' });
  await new Promise(r => setTimeout(r, 700));
  try {
    const h = await call('GET', '/health');
    ok('health mail+feature', h.d.mail === true && h.d.features.includes('auth-register-code'));
    const noCode = await call('POST', '/api/auth/register', { email: 'new@test.com', password: 'password1' });
    ok('register without code 401', noCode.status === 401);
    const badEmail = await call('POST', '/api/auth/send-code', { email: 'nope', purpose: 'register' });
    ok('send-code bad email 422', badEmail.status === 422);
    const sent = await call('POST', '/api/auth/send-code', { email: 'new@test.com', purpose: 'register' });
    ok('send-code ok', sent.status === 200 && sent.d.ok === true);
    const again = await call('POST', '/api/auth/send-code', { email: 'new@test.com', purpose: 'register' });
    ok('resend within 60s 429', again.status === 429);
    const part = captured.split(/--baoku_[0-9a-f]+/)[1] || captured;
    const body = Buffer.from((part.split('\r\n\r\n')[1] || '').replace(/\s/g, ''), 'base64').toString();
    const m = body.match(/验证码是 (\d{6})/);
    ok('mail captured 6-digit code', Boolean(m));
    const wrong = m && m[1] === '000000' ? '111111' : '000000';
    const badCode = await call('POST', '/api/auth/register', { email: 'new@test.com', password: 'password1', code: wrong });
    ok('register wrong code 401', badCode.status === 401);
    const reg = await call('POST', '/api/auth/register', { email: 'new@test.com', password: 'password1', code: m && m[1] });
    ok('register with code 200+token', reg.status === 200 && Boolean(reg.d.token));
    const reuse = await call('POST', '/api/auth/register', { email: 'new@test.com', password: 'password1', code: m && m[1] });
    ok('code reuse refused', reuse.status !== 200);
    const login = await call('POST', '/api/auth/login', { email: 'new@test.com', password: 'password1' });
    ok('login no code needed', login.status === 200 && Boolean(login.d.token));
  } finally { srv.kill(); smtp.close(); }
  console.log(fails ? ('FAILURES ' + fails) : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
