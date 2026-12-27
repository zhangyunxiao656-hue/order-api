'use strict';
const { spawn } = require('child_process');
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
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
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
    // register admin + normal (mock mail: code bypass? register may need code when mailConfigured)
    let a = await call('POST', '/api/auth/register', { email: 'boss@baoku.test', password: 'password123' });
    if (!a.d.token) { // try login path if already exists / code flow differs
      a = await call('POST', '/api/auth/login', { email: 'boss@baoku.test', password: 'password123' }); }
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
    let u = await call('POST', '/api/auth/register', { email: 'user@baoku.test', password: 'password123' });
    if (!u.d.token) u = await call('POST', '/api/auth/login', { email: 'user@baoku.test', password: 'password123' });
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
  } finally { srv.kill(); }
  console.log('admin-session-auth: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
