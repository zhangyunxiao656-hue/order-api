// 个人合并：头像/昵称/头衔/签名保存，防冒充，订单同页汇总
const { spawn } = require('child_process');
const PORT = 3201, BASE = 'http://127.0.0.1:' + PORT;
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
    ok('health personal-profile-merged', (h.d.features || []).includes('personal-profile-merged'));
    const u = await call('POST', '/api/auth/register', { email: 'merge@example.com', password: 'password123' });
    ok('register empty profile', u.status === 200 && u.d.user.nickname === '' && u.d.user.title === '');
    const save = await call('POST', '/api/auth/profile',
      { nickname: '小明同学', title: '考研人', signature: '今年上岸，资料互助。', avatar: 'color:teal' }, u.d.token);
    ok('save profile', save.status === 200 && save.d.user.nickname === '小明同学' &&
      save.d.user.title === '考研人' && save.d.user.signature.includes('上岸') && save.d.user.avatar === 'color:teal');
    const me = await call('GET', '/api/auth/me', null, u.d.token);
    ok('me profile persisted', me.d.user.nickname === '小明同学' && me.d.user.title === '考研人');
    ok('me order summary empty', me.d.order_summary && me.d.order_summary.total === 0 && me.d.order_summary.unpaid === 0);
    const fake = await call('POST', '/api/auth/profile', { title: '宝库官方管理员' }, u.d.token);
    ok('reserved title rejected', fake.status === 422);
    const badAv = await call('POST', '/api/auth/profile', { avatar: 'https://evil.example/x.png' }, u.d.token);
    ok('external avatar rejected', badAv.status === 422);
    const imgAv = await call('POST', '/api/auth/profile',
      { avatar: 'data:image/png;base64,iVBORw0KGgo=' }, u.d.token);
    ok('data avatar accepted', imgAv.status === 200 && imgAv.d.user.avatar.startsWith('data:image/png'));
    const phoneOnly = await call('POST', '/api/auth/profile', { phone: '13800000000' }, u.d.token);
    ok('phone-only keeps profile', phoneOnly.status === 200 && phoneOnly.d.user.nickname === '小明同学' && phoneOnly.d.user.phone === '13800000000');
    const order = await call('POST', '/api/orders',
      { subject: '简历制作', contact: 'merge@example.com', requirements: '需要一份投递互联网运营岗位的简历成品，含项目经历排版。' }, u.d.token);
    ok('order created', order.status === 201);
    const me2 = await call('GET', '/api/auth/me', null, u.d.token);
    ok('me orders merged', me2.d.orders.length === 1 && me2.d.order_summary.total === 1 && me2.d.order_summary.unpaid === 1);
    const anon = await call('POST', '/api/auth/profile', { nickname: 'x' });
    ok('anon profile 401', anon.status === 401);
    console.log(pass + '/' + (pass + fail) + (fail ? ' FAIL' : ' ALL PASS'));
    process.exitCode = fail ? 1 : 0;
  } finally { srv.kill(); }
})();
