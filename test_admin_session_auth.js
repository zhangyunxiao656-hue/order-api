'use strict';
const { spawn } = require('child_process');
const net = require('net');
let captured = '';
const smtp = net.createServer(sock => { let dataMode = false; sock.write('220 fake\r\n');
  sock.on('data', d => { const s = d.toString();
    if (dataMode) { captured += s; if (s.includes('\r\n.\r\n')) { dataMode = false; sock.write('250 queued\r\n'); } return; }
    for (const line of s.split('\r\n').filter(Boolean)) {
      if (/^(EHLO|HELO)/.test(line)) sock.write('250 fake\r\n');
      else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
      else if (/^(MAIL FROM|RCPT TO)/.test(line)) sock.write('250 ok\r\n');
      else if (line === 'DATA') { dataMode = true; sock.write('354 go\r\n'); }
      else if (line === 'QUIT') sock.write('221 bye\r\n');
      else sock.write('235 ok\r\n'); } }); });
function lastCode() { const parts = captured.split(/--baoku_[0-9a-f]+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    try { const body = Buffer.from((parts[i].split('\r\n\r\n')[1] || '').replace(/\s/g, ''), 'base64').toString();
      const m = body.match(/验证码是 (\d{6})/); if (m) return m[1]; } catch (e) {} } return null; }
const port = 3257, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0, ipSeq = 0;
function ok(n, c) { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; }
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.8.' + Math.floor(++ipSeq / 250) + '.' + (ipSeq % 250 + 1) }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
(async () => {
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), FREE_WEEK_END:'2020-01-01T00:00:00+08:00', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
      SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_SECURE: '0',
      ADMIN_TOKEN: 'test-admin', ADMIN_EMAILS: 'boss@baoku.test',
      MAIL_PROVIDER: '', APPWRITE_ENDPOINT: '', APPWRITE_PROJECT_ID: '', MAILJET_API_KEY: '', MAILJET_SECRET_KEY: '' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) break; }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    let h = await call('GET', '/health');
    ok('health feature admin-session-auth', h.d.features.includes('admin-session-auth'));
    // unauthenticated -> 401
    let r = await call('GET', '/api/admin/dashboard');
    ok('unauth dashboard 401', r.status === 401);
    r = await call('GET', '/api/orders');
    ok('unauth orders list 401', r.status === 401);
    // defense: admin email registration without mailbox code must be refused
    let a0 = await call('POST', '/api/auth/register', { email: 'boss@baoku.test', password: 'password123' });
    ok('admin register without code 401', a0.status === 401 && !a0.d.token);
    await call('POST', '/api/auth/send-code', { email: 'boss@baoku.test', purpose: 'register' });
    let a = await call('POST', '/api/auth/register', { email: 'boss@baoku.test', password: 'password123', code: lastCode() });
    ok('admin register/login token', Boolean(a.d.token));
    ok('admin role in user', a.d.user && a.d.user.role === 'admin' && a.d.user.permissions.includes('admin'));
    const admSess = { Authorization: 'Bearer ' + a.d.token };
    r = await call('GET', '/api/auth/me', null, admSess);
    ok('me role admin', r.d.user && r.d.user.role === 'admin');
    r = await call('GET', '/api/admin/dashboard', null, admSess);
    ok('admin session dashboard 200 no token', r.status === 200 && r.d.ok);
    r = await call('GET', '/api/orders', null, admSess);
    ok('admin session orders 200', r.status === 200);
    r = await call('GET', '/api/admin/complaints', null, admSess);
    ok('admin session complaints 200', r.status === 200);
    // normal user -> 403
    await call('POST', '/api/auth/send-code', { email: 'user@baoku.test', purpose: 'register' });
    let u = await call('POST', '/api/auth/register', { email: 'user@baoku.test', password: 'password123', code: lastCode() });
    ok('normal role user', u.d.user && u.d.user.role === 'user' && !u.d.user.permissions.includes('admin'));
    const usrSess = { Authorization: 'Bearer ' + u.d.token };
    r = await call('GET', '/api/admin/dashboard', null, usrSess);
    ok('normal session dashboard 403', r.status === 403);
    r = await call('GET', '/api/orders', null, usrSess);
    ok('normal session orders 403', r.status === 403);
    r = await call('POST', '/api/orders/NOPE/quote', { amount: 10 }, usrSess);
    ok('normal session quote 403', r.status === 403);
    // bad session -> 401
    r = await call('GET', '/api/admin/dashboard', null, { Authorization: 'Bearer deadbeef' });
    ok('bad session 401', r.status === 401);
    // token fallback still works
    r = await call('GET', '/api/admin/dashboard', null, { 'X-Admin-Token': 'test-admin' });
    ok('token fallback dashboard 200', r.status === 200);
    r = await call('GET', '/api/admin/dashboard', null, { 'X-Admin-Token': 'wrong' });
    ok('wrong token 401', r.status === 401);
    // audit log
    r = await call('GET', '/api/admin/audit-log', null, admSess);
    ok('audit log admin session', r.status === 200 && Array.isArray(r.d.events) && r.d.events.some(e => e.via === 'session' && e.result === 'ok'));
    ok('audit log no token values', !JSON.stringify(r.d).includes('test-admin'));
    r = await call('GET', '/api/admin/audit-log', null, usrSess);
    ok('audit log normal 403', r.status === 403);
  } finally { srv.kill(); smtp.close(); }
  console.log('admin-session-auth: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
