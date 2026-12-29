'use strict';
/* 积分券保毛利上限: 单张, 抵扣<=订单20%向下取整到元, 应付最低1元, 超额不找零不退分 */
const { spawn } = require('child_process');
const port = 3241, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0; const ok = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; };
let ipSeq = 0;
async function call(m, p, b, h) {
  const r = await fetch(base + p, { method: m, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.' + Math.floor(ipSeq / 250) + '.' + (ipSeq++ % 250 + 1) }, h || {}),
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const tok = t => ({ 'X-Forum-Token': t });
const admin = { 'X-Admin-Token': 'test-admin' };
(async () => {
  const env = Object.assign({}, process.env, { PORT: String(port), FREE_WEEK_END:'2020-01-01T00:00:00+08:00', ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' });
  delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env });
  try {
    let health;
    for (let i = 0; i < 50; i++) { try { health = await call('GET', '/health'); if (health.d.ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    ok('health points-cap-20pct', health.d.features.includes('points-cap-20pct'));
    async function verify(nick, email) {
      await call('POST', '/api/forum/verify/start', { nickname: nick, school: 'XX大学', edu_email: email });
      return call('POST', '/api/forum/verify/confirm', { nickname: nick, school: 'XX大学', edu_email: email, code: '123456' });
    }
    const reg = await call('POST', '/api/auth/register', { email: 'cap@test.com', password: 'password1' });
    const auth = { Authorization: 'Bearer ' + reg.d.token };
    let seq = 0;
    async function quote(amount, couponCode) {
      const o = await call('POST', '/api/orders', { subject: '简历', contact: 'cap@test.com',
        requirements: '做一份简历成品,突出实习经历和项目成果,交付Word和PDF', service_type: '简历制作',
        client_key: 'ck-cap-' + (++seq) }, auth);
      return call('POST', '/api/orders/' + o.d.order_id + '/quote',
        { amount, stage: 'balance', coupon_code: couponCode }, admin);
    }
    // 主用户: 新人5元券, 20元单上限4元 -> 截断抵4, 应付16, 超额1元不退
    const v1 = await verify('主用户', 'main@xx.edu.cn'); const t1 = v1.d.verify_token;
    let r = await call('GET', '/api/forum/wallet', null, tok(t1));
    ok('wallet rule states cap', /不超过订单金额20%/.test(r.d.wallet.rule) && /不找零不退分/.test(r.d.wallet.rule));
    const coupon5 = r.d.wallet.coupons.find(c => c.yuan === 5 && !c.used).code;
    r = await quote(20, coupon5);
    ok('20yuan order cap4 applied4 pay16', r.status === 200 && r.d.order.quote_amount === 16 &&
       r.d.coupon.yuan === 5 && r.d.coupon.applied_yuan === 4 && r.d.coupon.cap_yuan === 4);
    r = await quote(100, coupon5);
    ok('truncated coupon fully used, reuse blocked', r.status === 422);
    // 攒积分兑换两张10元券: 邀请同校同学
    r = await call('GET', '/api/forum/invite', null, tok(t1));
    const code = r.d.invite_code;
    for (let i = 0; i < 32; i++) {
      const v = await verify('同学' + i, 'stu' + i + '@xx.edu.cn');
      await call('POST', '/api/forum/invite/redeem', { code }, tok(v.d.verify_token));
    }
    r = await call('GET', '/api/forum/wallet', null, tok(t1));
    ok('points enough for two 10yuan coupons', r.d.wallet.balance >= 2000);
    const c1 = (await call('POST', '/api/forum/redeem', { yuan: 10 }, tok(t1))).d.coupon.code;
    const c2 = (await call('POST', '/api/forum/redeem', { yuan: 10 }, tok(t1))).d.coupon.code;
    ok('redeemed two 10yuan coupons', !!c1 && !!c2 && c1 !== c2);
    r = await quote(150, c1);
    ok('150yuan order 10coupon full applied10 pay140', r.status === 200 && r.d.order.quote_amount === 140 &&
       r.d.coupon.applied_yuan === 10 && r.d.coupon.cap_yuan === 30);
    r = await quote(1000, c2);
    ok('1000yuan order 10coupon full applied10 pay990', r.status === 200 && r.d.order.quote_amount === 990 &&
       r.d.coupon.applied_yuan === 10 && r.d.coupon.cap_yuan === 200);
    // 超比例截断口径: 25元单上限5元, 新人5元券刚好全额; 24元单上限4元截断
    const v2 = await verify('乙用户', 'b@xx.edu.cn');
    r = await call('GET', '/api/forum/wallet', null, tok(v2.d.verify_token));
    const b5 = r.d.wallet.coupons.find(c => c.yuan === 5 && !c.used).code;
    r = await quote(24, b5);
    ok('24yuan order cap floor4 applied4 pay20', r.status === 200 && r.d.order.quote_amount === 20 &&
       r.d.coupon.applied_yuan === 4 && r.d.coupon.cap_yuan === 4);
    const v3 = await verify('丙用户', 'c@xx.edu.cn');
    r = await call('GET', '/api/forum/wallet', null, tok(v3.d.verify_token));
    const d5 = r.d.wallet.coupons.find(c => c.yuan === 5 && !c.used).code;
    r = await quote(4, d5);
    ok('4yuan order cap0 rejected', r.status === 422 && /上限为0/.test(r.d.detail || ''));
    r = await quote(50, d5);
    ok('coupon not consumed by cap0 reject, 50yuan applied5 pay45', r.status === 200 &&
       r.d.order.quote_amount === 45 && r.d.coupon.applied_yuan === 5);
    // 应付最低1元: 5元单上限1元
    const v4 = await verify('丁用户', 'd@xx.edu.cn');
    r = await call('GET', '/api/forum/wallet', null, tok(v4.d.verify_token));
    const e5 = r.d.wallet.coupons.find(c => c.yuan === 5 && !c.used).code;
    r = await quote(5, e5);
    ok('5yuan order cap1 pay4 >=1', r.status === 200 && r.d.order.quote_amount === 4 && r.d.coupon.applied_yuan === 1);
    // FAQ 文案同步
    r = await call('GET', '/api/forum/faq?q=' + encodeURIComponent('积分'));
    ok('faq states cap', JSON.stringify(r.d).includes('不超过订单金额20%'));
  } finally { srv.kill(); }
  console.log(fail ? 'FAILURES ' + fail : 'ALL PASS ' + pass); process.exit(fail ? 1 : 0);
})();
