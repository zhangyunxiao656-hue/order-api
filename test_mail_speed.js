'use strict';
/* 发码提速：自有通道优先于 Appwrite / 30s 重发旧码仍有效 / 主通道挂自动切 Appwrite 兜底 */
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
let captured = [], appwriteHits = 0;
const smtp = net.createServer(sock => {
  let dataMode = false, buf = '';
  sock.write('220 fake\r\n');
  sock.on('data', d => {
    const s = d.toString();
    if (dataMode) { buf += s; if (s.includes('\r\n.\r\n')) { dataMode = false; captured.push(buf); buf = ''; sock.write('250 queued\r\n'); } return; }
    for (const line of s.split('\r\n').filter(Boolean)) {
      if (/^(EHLO|HELO)/.test(line)) sock.write('250 fake\r\n');
      else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
      else if (/^(MAIL FROM|RCPT TO)/.test(line)) sock.write('250 ok\r\n');
      else if (line === 'DATA') { dataMode = true; sock.write('354 go\r\n'); }
      else if (line === 'QUIT') sock.write('221 bye\r\n');
      else sock.write('235 ok\r\n');
    }
  });
});
const appwrite = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('/account/tokens/email')) { appwriteHits++; return res.end(JSON.stringify({ $id: 'tok1', userId: 'tok1' })); }
    if (req.url.includes('/account/sessions/token')) {
      let j = {}; try { j = JSON.parse(b); } catch (e) {}
      if (j.secret === '123456') return res.end(JSON.stringify({ $id: 'sess1' }));
      res.statusCode = 400; return res.end(JSON.stringify({ message: 'bad' }));
    }
    res.statusCode = 404; res.end('{}');
  });
});
let fails = 0;
function ok(name, cond) { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) fails++; }
async function call(base, method, path, body) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8000' },
    body: body ? JSON.stringify(body) : undefined });
  let d = null; try { d = JSON.parse(await r.text()); } catch (e) {}
  return { status: r.status, d };
}
function codeOf(raw) {
  const part = raw.split(/--baoku_[0-9a-f]+/)[1] || raw;
  const body = Buffer.from((part.split('\r\n\r\n')[1] || '').replace(/\s/g, ''), 'base64').toString();
  const m = body.match(/验证码是 (\d{6})/); return m && m[1];
}
function cleanEnv(extra) {
  const env = Object.assign({}, process.env, extra);
  for (const k of Object.keys(env)) if (/SUPABASE|MAIL_PROVIDER|MAILJET|BREVO|AHASEND|MAILEROO|ELASTIC|SMTP2GO|MAILTRAP|SENDPULSE|SENDGRID|ZEPTO|MAILERSEND|RESEND|EMAILJS/.test(k)) delete env[k];
  return env;
}
(async () => {
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  await new Promise(r => appwrite.listen(0, '127.0.0.1', r));
  const aw = 'http://127.0.0.1:' + appwrite.address().port + '/v1';
  // 实例1：SMTP + Appwrite 同时配 -> 应走 SMTP，Appwrite 零调用
  const base1 = 'http://127.0.0.1:3197';
  const srv1 = spawn('node', [__dirname + '/server.js'], { stdio: 'pipe', env: cleanEnv({
    PORT: '3197', ADMIN_TOKEN: 't', MAIL_CODE_COOLDOWN_MS: '1000',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_SECURE: '0',
    APPWRITE_ENDPOINT: aw, APPWRITE_PROJECT_ID: 'proj' }) });
  await new Promise(r => setTimeout(r, 700));
  try {
    const h = await call(base1, 'GET', '/health');
    ok('health providers smtp first, appwrite fallback', h.d.mail_providers[0] === 'smtp' && h.d.mail_providers.includes('appwrite') && h.d.features.includes('mail-fast-fallback'));
    const s1 = await call(base1, 'POST', '/api/auth/send-code', { email: 'a@test.com', purpose: 'register' });
    ok('send via smtp with server_ms', s1.status === 200 && s1.d.provider === 'smtp' && typeof s1.d.server_ms === 'number');
    ok('appwrite not called when smtp works', appwriteHits === 0);
    const again = await call(base1, 'POST', '/api/auth/send-code', { email: 'a@test.com', purpose: 'register' });
    ok('resend inside cooldown 429', again.status === 429);
    await new Promise(r => setTimeout(r, 1100));
    const s2 = await call(base1, 'POST', '/api/auth/send-code', { email: 'a@test.com', purpose: 'register' });
    ok('resend after cooldown ok', s2.status === 200 && captured.length === 2);
    const oldCode = codeOf(captured[0]), newCode = codeOf(captured[1]);
    ok('two distinct mails captured', Boolean(oldCode && newCode));
    const regOld = await call(base1, 'POST', '/api/auth/register', { email: 'a@test.com', password: 'password1', code: oldCode });
    ok('old code still valid after resend', regOld.status === 200 && Boolean(regOld.d.token));
    const h2 = await call(base1, 'GET', '/health');
    ok('health last_send stats', h2.d.mail_last_provider === 'smtp' && typeof h2.d.mail_last_ms === 'number');
  } finally { srv1.kill(); }
  // 实例2：SMTP 死端口 + Appwrite mock -> 自动切 Appwrite，码可验
  const base2 = 'http://127.0.0.1:3196';
  const srv2 = spawn('node', [__dirname + '/server.js'], { stdio: 'pipe', env: cleanEnv({
    PORT: '3196', ADMIN_TOKEN: 't',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_SECURE: '0',
    APPWRITE_ENDPOINT: aw, APPWRITE_PROJECT_ID: 'proj' }) });
  await new Promise(r => setTimeout(r, 700));
  try {
    const t0 = Date.now();
    const s = await call(base2, 'POST', '/api/auth/send-code', { email: 'b@test.com', purpose: 'register' });
    ok('fallback to appwrite fast', s.status === 200 && s.d.provider === 'appwrite' && Date.now() - t0 < 5000);
    const reg = await call(base2, 'POST', '/api/auth/register', { email: 'b@test.com', password: 'password1', code: '123456' });
    ok('appwrite code verifies', reg.status === 200 && Boolean(reg.d.token));
  } finally { srv2.kill(); smtp.close(); appwrite.close(); }
  console.log(fails ? ('FAILURES ' + fails) : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
