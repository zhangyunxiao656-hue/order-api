'use strict';
/* Regression tests 2026-12-26: client_key truncation collision, balance-stage
   key bypass/re-issue, comma/yen amount parsing, cancelled re-quote, tail
   allocation, concurrent notify/order dedup. Memory mode, no mail, no money. */
const { spawn } = require('child_process');
const PORT = 18788, BASE = 'http://127.0.0.1:' + PORT;
const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(PORT), FREE_WEEK_END:'2020-01-01T00:00:00+08:00',
  ADMIN_TOKEN: 'test-admin', PAY_SIGN_SECRET: 'test-sign', PAY_NOTIFY_SECRET: 'test-notify' };
const srv = spawn('node', ['server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
function ok(name, cond) { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) fails++; }
async function req(method, path, body, headers = {}) {
  const r = await fetch(BASE + path, { method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, j };
}
const A = { 'X-Admin-Token': 'test-admin' }, N = { 'X-Notify-Secret': 'test-notify' };
const REQ = '需求内容一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯';
async function mkOrder(clientKey, contact) {
  return req('POST', '/api/orders', { subject: '简历制作', contact: contact || 'test@example.com',
    requirements: REQ, service_type: '简历制作', client_key: clientKey });
}
(async () => {
  try {
    for (let i = 0; i < 50; i++) { try { const h = await req('GET', '/health');
      if (h.j && h.j.ok) break; } catch (e) {} await sleep(100); }

    /* client_key: differing only after char 80 must not collide */
    const prefix = '服务|档位|格式|2026-12-30|简历制作|test@example.com|' + '需'.repeat(60);
    const o1 = await mkOrder(prefix + 'AAAA'), o2 = await mkOrder(prefix + 'BBBB');
    ok('long client_key no truncation collision',
      o1.status === 201 && o2.status === 201 && o1.j.order_id !== o2.j.order_id);
    const o1b = await mkOrder(prefix + 'AAAA');
    ok('same client_key+contact dedups', o1b.j.dedup === true && o1b.j.order_id === o1.j.order_id);
    const oOther = await mkOrder(prefix + 'AAAA', 'other@example.com');
    ok('same client_key other contact is new order',
      oOther.status === 201 && oOther.j.order_id !== o1.j.order_id);

    /* deposit -> balance: old key must not unlock, admin paid must re-issue */
    const id = o1.j.order_id;
    let q = await req('POST', '/api/orders/' + id + '/quote', { amount: 25, stage: 'deposit' }, A);
    ok('deposit quote 25.01', q.status === 200 && q.j.order.pay_amount === 25.01);
    let n = await req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', text: '支付宝收款25.01元', notification_id: 'reg-1' }, N);
    ok('deposit notify matched', n.status === 200 && n.j.matched === true);
    let d = await req('GET', '/api/orders/' + id + '?contact=test@example.com');
    const oldKey = d.j.order.delivery_key;
    ok('deposit key visible to owner', /^KEY-/.test(oldKey || ''));
    q = await req('POST', '/api/orders/' + id + '/quote', { amount: 25, stage: 'balance' }, A);
    ok('balance requote quoted', q.status === 200 && q.j.order.status === 'quoted');
    d = await req('GET', '/api/orders/' + id + '?contact=test@example.com');
    ok('no delivery_key while balance unpaid', !d.j.order.delivery_key);
    const bypass = await req('POST', '/api/orders/' + id + '/redeem', { key: oldKey });
    ok('old deposit key cannot bypass balance', bypass.status === 422);
    const paid = await req('POST', '/api/orders/' + id + '/paid',
      { amount: q.j.order.pay_amount, channel: 'alipay' }, A);
    ok('admin paid balance re-issues key', paid.status === 200 && /^KEY-/.test(paid.j.key || '') &&
      paid.j.key !== oldKey && paid.j.order.status === 'balance_paid');
    const red = await req('POST', '/api/orders/' + id + '/redeem', { key: paid.j.key });
    ok('new balance key redeems', red.status === 200 && red.j.order.status === 'unlocked');
    q = await req('POST', '/api/orders/' + id + '/quote', { amount: 10, stage: 'deposit' }, A);
    ok('unlocked order cannot requote', q.status === 409);

    /* amount parsing */
    const o3 = await mkOrder('reg-ck3');
    q = await req('POST', '/api/orders/' + o3.j.order_id + '/quote', { amount: 1000, stage: 'deposit' }, A);
    n = await req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', text: '支付宝收款1,000.01元', notification_id: 'reg-3' }, N);
    ok('comma amount 1,000.01 matched', n.status === 200 && n.j.matched === true &&
      n.j.order_id === o3.j.order_id);
    const o4 = await mkOrder('reg-ck4');
    q = await req('POST', '/api/orders/' + o4.j.order_id + '/quote', { amount: 40, stage: 'deposit' }, A);
    n = await req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', text: '到账¥' + q.j.order.pay_amount, notification_id: 'reg-4' }, N);
    ok('yen-sign amount matched', n.status === 200 && n.j.matched === true);
    n = await req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', amount: 25.015, notification_id: 'reg-5' }, N);
    ok('sub-cent amount field rejected', n.status === 422);
    n = await req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', text: '到账提醒 2026年12月', notification_id: 'reg-6' }, N);
    ok('date text is not an amount', n.status === 422);

    /* quote guards + tail allocation */
    const o5 = await mkOrder('reg-ck5');
    const paidEarly = await req('POST', '/api/orders/' + o5.j.order_id + '/paid', { amount: 1 }, A);
    ok('paid wrong amount refused (auto-quoted)', paidEarly.status === 422);
    q = await req('POST', '/api/orders/' + o5.j.order_id + '/quote', { amount: 10, stage: 'bogus' }, A);
    ok('bogus stage refused', q.status === 422);
    q = await req('POST', '/api/orders/' + o5.j.order_id + '/quote', { amount: 10.005, stage: 'deposit' }, A);
    ok('sub-cent quote refused', q.status === 422);
    const qa = await req('POST', '/api/orders/' + o5.j.order_id + '/quote', { amount: 20, stage: 'deposit' }, A);
    const o6 = await mkOrder('reg-ck6');
    const qb = await req('POST', '/api/orders/' + o6.j.order_id + '/quote', { amount: 30, stage: 'deposit' }, A);
    const o7 = await mkOrder('reg-ck7');
    const qc = await req('POST', '/api/orders/' + o7.j.order_id + '/quote', { amount: 20, stage: 'deposit' }, A);
    ok('tail by pay_amount: diff amount reuses tail1, same amount gets tail2',
      qa.j.order.pay_amount === 20.01 && qb.j.order.pay_amount === 30.01 &&
      qc.j.order.pay_amount === 20.02);
    await req('POST', '/api/orders/' + o6.j.order_id + '/status', { status: 'cancelled' }, A);
    q = await req('POST', '/api/orders/' + o6.j.order_id + '/quote', { amount: 10, stage: 'deposit' }, A);
    ok('cancelled order cannot requote', q.status === 409);

    /* concurrency: duplicate notify (different ids) issues exactly once */
    const amt = qa.j.order.pay_amount;
    const [n1, n2] = await Promise.all([1, 2].map(i => req('POST', '/api/pay/alipay-notify',
      { package: 'com.eg.android.AlipayGphone', amount: amt, notification_id: 'reg-cc' + i }, N)));
    const matched = [n1, n2].filter(x => x.j && x.j.matched).length;
    ok('concurrent notify matched exactly once', matched === 1);
    const [c1, c2] = await Promise.all([mkOrder('reg-ck-conc'), mkOrder('reg-ck-conc')]);
    ok('concurrent same client_key one order',
      c1.j.order_id === c2.j.order_id && [c1, c2].filter(x => x.j.dedup).length === 1);
  } catch (e) { console.error(e); fails++; }
  srv.kill();
  if (fails) console.error(out);
  console.log(fails ? 'FAILURES ' + fails : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
