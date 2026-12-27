'use strict';
const { spawn } = require('child_process');
const port = 3251, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0, ipSeq = 0;
function ok(n, c) { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; }
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.9.' + Math.floor(++ipSeq / 250) + '.' + (ipSeq % 250 + 1) }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const adm = { 'X-Admin-Token': 'test-admin' };
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
      ADMIN_TOKEN: 'test-admin', MAIL_PROVIDER: 'mock' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) break; }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    let r = await call('GET', '/api/admin/dashboard');
    ok('dashboard unauth 401', r.status === 401);
    r = await call('GET', '/api/admin/dashboard', null, { 'X-Admin-Token': 'wrong' });
    ok('dashboard wrong token 401', r.status === 401);
    await call('POST', '/api/track', { page: 'forum', from: 'v2ex' });
    await call('POST', '/api/track', { page: 'forum', from: 'v2ex' });
    await call('POST', '/api/track', { page: 'home', from: 'direct' });
    r = await call('GET', '/api/admin/dashboard', null, adm);
    ok('dashboard ok', r.status === 200 && r.d.ok);
    ok('traffic aggregate 3', r.d.traffic.total === 3);
    ok('traffic from counted', r.d.traffic.days[0].froms.v2ex === 2);
    ok('trend7 length', r.d.trend7.length === 7 && r.d.trend30.length === 30);
    ok('trend traffic today', r.d.trend7[6].traffic === 3);
    ok('orders split revenue vs quoted', 'revenue_yuan' in r.d.orders && 'quoted_yuan' in r.d.orders);
    ok('funnel present', r.d.funnel.visits === 3 && 'rates_pct' in r.d.funnel);
    ok('alerts present', 'pending_verify' in r.d.alerts && 'reports' in r.d.alerts);
    ok('identity dist present', typeof r.d.identity_dist === 'object');
    ok('note caliber', /真实到账/.test(r.d.note));
  } finally { srv.kill(); }
  console.log('dashboard: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
