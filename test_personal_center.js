// 个人中心权限：管理员邮箱 role=admin，普通用户 role=user，未登录 me 401
const { spawn } = require('child_process');
const PORT = 3199, BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('ok', name); } else { fail++; console.log('FAIL', name); } }
async function call(method, path, body, token) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(PORT), ADMIN_EMAILS: 'boss@example.com', ADMIN_TOKEN: 'test-admin-token' } });
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 200)); }
    const h = await call('GET', '/health');
    ok('health personal-center', (h.d.features || []).includes('personal-center'));
    const boss = await call('POST', '/api/auth/register', { email: 'boss@example.com', password: 'password123' });
    ok('admin register role', boss.status === 200 && boss.d.user.role === 'admin' && boss.d.user.permissions.includes('admin'));
    const meBoss = await call('GET', '/api/auth/me', null, boss.d.token);
    ok('admin me role', meBoss.d.user.role === 'admin');
    const user = await call('POST', '/api/auth/register', { email: 'stu@example.com', password: 'password123' });
    ok('user register role', user.status === 200 && user.d.user.role === 'user' && !user.d.user.permissions.includes('admin'));
    const meUser = await call('GET', '/api/auth/me', null, user.d.token);
    ok('user me orders array', meUser.d.user.role === 'user' && Array.isArray(meUser.d.orders));
    const anon = await call('GET', '/api/auth/me');
    ok('anon me 401', anon.status === 401);
    const login = await call('POST', '/api/auth/login', { email: 'boss@example.com', password: 'password123' });
    ok('admin login role', login.d.user.role === 'admin');
    console.log(pass + '/' + (pass + fail) + (fail ? ' FAIL' : ' ALL PASS'));
    process.exitCode = fail ? 1 : 0;
  } finally { srv.kill(); }
})();
