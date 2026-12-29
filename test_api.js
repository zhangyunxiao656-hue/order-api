'use strict';
/* 端到端自测：内存模式起服务，跑 注册→下单去重→报价尾数→少一分拒发→到账发密钥→解锁 */
const { spawn } = require('child_process');
const port = 3199, base = 'http://127.0.0.1:' + port;
const env = Object.assign({}, process.env, { PORT: String(port), FREE_WEEK_END:'2020-01-01T00:00:00+08:00', ADMIN_TOKEN: 'test-admin',
  PAY_SIGN_SECRET: 'test-sign', ALLOWED_ORIGIN: 'http://127.0.0.1:8000' });
delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
const srv = spawn('node', [__dirname + '/server.js'], { env, stdio: 'pipe' });
let fails = 0;
function ok(name, cond) { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) fails++; }
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method,
    headers: Object.assign({ 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8000' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let d = null; try { d = JSON.parse(text); } catch (e) {}
  return { status: r.status, d, text, cors: r.headers.get('access-control-allow-origin') };
}
(async () => {
  await new Promise(r => setTimeout(r, 600));
  try {
    const h = await call('GET', '/health');
    ok('health memory+features', h.d.db === 'memory' && h.d.features.includes('files'));
    const reg = await call('POST', '/api/auth/register', { email: 'a@test.com', password: 'password1', phone: '13800000000' });
    ok('register+phone', reg.status === 200 && reg.d.token && reg.d.user.phone === '13800000000');
    const auth = { Authorization: 'Bearer ' + reg.d.token };
    const bad = await call('POST', '/api/auth/login', { email: 'a@test.com', password: 'wrongpass' });
    ok('wrong password 401', bad.status === 401);
    const orderBody = { subject: '简历', contact: 'a@test.com', requirements: '需要优化一页简历，突出实习经历和项目成果。',
      service_type: '简历优化', client_key: 'ck-1' };
    const o1 = await call('POST', '/api/orders', orderBody, auth);
    const o2 = await call('POST', '/api/orders', orderBody, auth);
    ok('order+dedup', o1.status === 201 && o2.d.dedup === true && o1.d.order_id === o2.d.order_id);
    const id = o1.d.order_id, admin = { 'X-Admin-Token': 'test-admin' };
    ok('admin gate 401', (await call('GET', '/api/orders')).status === 401);
    const q = await call('POST', '/api/orders/' + id + '/quote', { amount: 20, stage: 'balance' }, admin);
    ok('quote tail+sig', q.d.order.pay_amount === 20.01 && q.d.order.tail === 1 && Boolean(q.d.order.pay_sig));
    const v = await call('POST', '/api/pay/verify', { order: id, amount: 20.01, tail: 1, sig: q.d.order.pay_sig });
    ok('pay verify', v.d.ok === true);
    const short = await call('POST', '/api/orders/' + id + '/paid', { amount: 20.0, channel: 'wechat' }, admin);
    ok('short pay refused', short.status === 422);
    const paid = await call('POST', '/api/orders/' + id + '/paid', { amount: 20.01, channel: 'wechat' }, admin);
    ok('paid key issued', /^KEY-[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(paid.d.key));
    const b64 = Buffer.from('hello delivery').toString('base64');
    const up = await call('POST', '/api/orders/' + id + '/files',
      { kind: 'delivery', name: 'final.txt', mime: 'text/plain', data_base64: b64 }, admin);
    ok('admin upload delivery', up.status === 201);
    const locked = await call('GET', '/api/orders/' + id + '/files/' + up.d.file_id, null, auth);
    ok('delivery locked before redeem', locked.status === 403);
    const mat = await call('POST', '/api/orders/' + id + '/files',
      { kind: 'material', name: 'mine.txt', mime: 'text/plain', data_base64: b64 }, auth);
    ok('customer upload material', mat.status === 201);
    const evil = await call('POST', '/api/orders/' + id + '/files',
      { kind: 'material', name: 'x.html', data_base64: b64 }, auth);
    ok('html upload refused', evil.status === 422);
    const wrongKey = await call('POST', '/api/orders/' + id + '/redeem', { key: 'KEY-0000-0000-0000-0000' });
    ok('wrong key refused', wrongKey.status === 422);
    const redeem = await call('POST', '/api/orders/' + id + '/redeem', { key: paid.d.key });
    ok('redeem unlocks', redeem.d.ok === true && redeem.d.order.status === 'unlocked');
    const again = await call('POST', '/api/orders/' + id + '/redeem', { key: paid.d.key });
    ok('key one-time', again.status === 422);
    const dl = await call('GET', '/api/orders/' + id + '/files/' + up.d.file_id, null, auth);
    ok('download after unlock', dl.d.ok === true && Buffer.from(dl.d.data_base64, 'base64').toString() === 'hello delivery');
    const me = await call('GET', '/api/auth/me', null, auth);
    ok('my orders', me.d.orders.length === 1 && me.d.orders[0].status === 'unlocked');
    const guest = await call('GET', '/api/orders/' + id + '?contact=a@test.com');
    ok('guest query with contact', guest.d.order && guest.d.files.length === 2);
    const anon = await call('GET', '/api/orders/' + id);
    ok('anon only status', anon.d.status === 'unlocked' && !anon.d.order);
    const rev = await call('POST', '/api/orders/' + id + '/review', { rating: 5, text: '交付很快，排版很好看' }, auth);
    ok('review submitted', rev.status === 201);
    ok('review hidden before approve', (await call('GET', '/api/reviews')).d.reviews.length === 0);
    const adminRevs = await call('GET', '/api/admin/reviews', null, admin);
    await call('POST', '/api/admin/reviews/' + adminRevs.d.reviews[0].review_id + '/approve', {}, admin);
    ok('review public after approve', (await call('GET', '/api/reviews')).d.reviews.length === 1);
    const csv = await call('GET', '/api/admin/export.csv', null, admin);
    ok('csv export', csv.text.includes(id));
    const chg = await call('POST', '/api/auth/change-password',
      { old_password: 'password1', new_password: 'password2' }, auth);
    const relogin = await call('POST', '/api/auth/login', { email: 'a@test.com', password: 'password2' });
    ok('change password', chg.d.ok === true && relogin.status === 200);
    ok('cors header', h.cors === 'http://127.0.0.1:8000');
  } catch (e) { console.error(e); fails++; }
  srv.kill();
  console.log(fails ? 'FAILURES ' + fails : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
