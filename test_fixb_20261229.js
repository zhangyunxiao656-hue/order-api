'use strict';
/* fixB 2026-12-29: 迟付自动认单 / 注册看板total / activity文案 / 全站留IP / 免费应付0 */
const { spawn } = require('child_process');
let pass = 0, fail = 0;
const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function start(port, extra) {
  const env = Object.assign({}, process.env, { PORT: String(port), ADMIN_TOKEN: 'test-admin',
    PAY_SIGN_SECRET: 'test-sign', PAY_NOTIFY_SECRET: 'test-notify' }, extra);
  delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env });
  const base = 'http://127.0.0.1:' + port;
  const call = async (m, p, b, h) => {
    const r = await fetch(base + p, { method: m,
      headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}),
      body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  };
  for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health');
    if (h.d.ok) break; } catch (e) {} await sleep(100); }
  return { srv, call };
}
(async () => {
  const adm = { 'X-Admin-Token': 'test-admin' };
  // --- free week server ---
  let { srv, call } = await start(3261, { FREE_WEEK_END: '2027-01-05T08:32:53+08:00' });
  try {
    const h = await call('GET', '/health');
    ok('health fixb feature', h.d.features.includes('fixb-20261229-v1'));
    const reg = await call('POST', '/api/auth/register',
      { email: 'fixb@test.com', password: 'password1' }, { 'X-Forwarded-For': '5.6.7.8' });
    ok('register ok', reg.status === 200 && Boolean(reg.d.token));
    let r = await call('GET', '/api/forum/leaderboards');
    ok('lb total=registered not 0', r.d.total_users >= 1 && r.d.registered_users >= 1 && r.d.ranked_users === 0);
    r = await call('GET', '/api/forum/activity');
    ok('activity free copy', r.d.free_week === true && r.d.payable_yuan === 0 &&
      /全部免费一星期/.test(r.d.name) && /应付0/.test(r.d.rule) && r.d.trial_active_users >= 1);
    r = await call('POST', '/api/track', { page: 'home', from: 'direct' },
      { 'X-Forwarded-For': '5.6.7.8', 'User-Agent': 'fixb-test' });
    ok('track ip_recorded', r.d.ip_recorded === true);
    r = await call('GET', '/api/admin/visitors', null, adm);
    ok('visitors has ip', r.d.unique_ips >= 1 && r.d.visitors.some(v => v.ip === '5.6.7.8'));
    r = await call('GET', '/api/admin/visitors');
    ok('visitors unauth 401', r.status === 401);
    const o = await call('POST', '/api/orders', { subject: '简历', contact: 'fixb@test.com',
      requirements: '需要优化一页简历，突出实习经历和项目成果。', service_type: '简历制作' },
      { Authorization: 'Bearer ' + reg.d.token, 'X-Forwarded-For': '5.6.7.8' });
    ok('free order due0', o.status === 201 && o.d.order.pay_amount === 0 &&
      o.d.order.due_amount === 0 && o.d.order.status === 'in_progress');
    r = await call('POST', '/api/orders/' + o.d.order_id + '/quote', { amount: 25, stage: 'deposit' }, adm);
    ok('manual quote free due0', r.d.due_amount === 0 && r.d.order.pay_amount === 0 &&
      r.d.order.due_amount === 0 && r.d.order.status === 'in_progress');
    r = await call('GET', '/api/admin/dashboard', null, adm);
    ok('dashboard registered>=1 + visitors', r.d.registered_users >= 1 &&
      r.d.traffic.unique_ips >= 1 && r.d.traffic.visitors_today >= 1);
    r = await call('GET', '/api/admin/users', null, adm);
    ok('admin users register_ip', r.d.users.some(u => u.register_ip === '5.6.7.8'));
  } finally { srv.kill(); }
  // --- paid server: late payment auto-match ---
  ({ srv, call } = await start(3262, { FREE_WEEK_END: '2020-01-01T00:00:00+08:00', PAY_EXPIRE_MS: '50' }));
  try {
    const o = await call('POST', '/api/orders', { subject: '简历', contact: 'late@test.com',
      requirements: '需要优化一页简历，突出实习经历和项目成果。', service_type: '简历制作' });
    const id = o.d.order_id;
    let r = await call('POST', '/api/orders/' + id + '/quote', { amount: 12.5, stage: 'deposit' }, adm);
    ok('quote 12.51', r.d.order.pay_amount === 12.51 && r.d.order.due_amount === 12.51);
    await sleep(150); // expire
    const payload = { channel: 'wechat', package: 'com.tencent.mm', title: '微信支付',
      text: '微信收款12.51元', notification_id: 'late-001', posted_at: new Date().toISOString() };
    r = await call('POST', '/api/pay/notify', payload, { 'X-Notify-Secret': 'test-notify' });
    ok('late unique exact auto-matched+key', r.status === 200 && r.d.matched === true &&
      r.d.late_paid === true && r.d.key_issued === true && r.d.order_id === id);
    r = await call('POST', '/api/pay/notify', payload, { 'X-Notify-Secret': 'test-notify' });
    ok('late duplicate dedup', r.d.dedup === true);
    r = await call('GET', '/api/orders/' + id + '?contact=late%40test.com');
    ok('late order deposit_paid+key', r.d.order.status === 'deposit_paid' &&
      /^KEY-/.test(r.d.order.delivery_key || ''));
    r = await call('POST', '/api/pay/notify', { channel: 'wechat', package: 'com.tencent.mm',
      text: '微信收款13.00元', notification_id: 'late-002' }, { 'X-Notify-Secret': 'test-notify' });
    ok('unmatched 13 recon 202', r.status === 202 && r.d.matched === false);
    r = await call('POST', '/api/pay/notify', { channel: 'wechat', package: 'com.fake',
      amount: 1, notification_id: 'late-003' }, { 'X-Notify-Secret': 'test-notify' });
    ok('wechat wrong package 422', r.status === 422);
    r = await call('GET', '/api/forum/activity');
    ok('activity post-free copy', r.d.free_week === false && /认证/.test(r.d.name));
  } finally { srv.kill(); }
  console.log(fail ? 'FAILURES ' + fail : 'ALL PASS ' + pass);
  process.exit(fail ? 1 : 0);
})();
