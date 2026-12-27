'use strict';
const { spawn } = require('child_process');
const port = 3244, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0, ipSeq = 0;
function ok(n, c) { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; }
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '9.8.' + Math.floor(++ipSeq / 250) + '.' + (ipSeq % 250 + 1) }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const tok = t => ({ 'X-Forum-Token': t });
const adm = { 'X-Admin-Token': 'test-admin' };
async function edu(nick, email, device) {
  await call('POST', '/api/forum/verify/start', { nickname: nick, school: 'XX大学', edu_email: email });
  const r = await call('POST', '/api/forum/verify/confirm',
    { nickname: nick, school: 'XX大学', edu_email: email, code: '123456', device_hash: device });
  return r.d;
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
      ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) break; }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    const amb = await edu('大使甲', 'amb@xx.edu.cn', 'aaaa1111bbbb2222');
    let r = await call('POST', '/api/forum/ambassador/apply',
      { reason: '我是班委，能组织同学一起用校内论坛和资料库', resources: '班委+计算机协会' }, tok(amb.verify_token));
    ok('ambassador apply pending', r.status === 201);
    const applyId = r.d.apply_id;
    r = await call('POST', '/api/forum/ambassador/apply',
      { reason: '重复申请测试理由足够长足够长', resources: 'x' }, tok(amb.verify_token));
    ok('duplicate apply blocked', r.status === 409);
    r = await call('GET', '/api/admin/ambassadors', null, adm);
    ok('admin sees apply', r.d.applies.some(a => a.apply_id === applyId));
    r = await call('POST', '/api/admin/ambassadors/' + applyId + '/approve', {}, adm);
    ok('admin approve ambassador badge', r.status === 200 && r.d.ambassador && r.d.badge.includes('校园大使'));
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('ambassador me invite+materials', r.d.ambassador && r.d.invite_code && r.d.materials.script.includes('XX大学'));
    const code = r.d.invite_code;

    /* invitee verified but not active -> delayed, no reward yet */
    const inv1 = await edu('被邀一', 'i1@xx.edu.cn', 'cccc3333dddd4444');
    r = await call('POST', '/api/forum/invite/redeem', { code }, tok(inv1.verify_token));
    ok('invite redeem ok', r.status === 200);
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('reward delayed before active', r.d.earnings.total_points === 0 && r.d.stats.verified === 1);
    await call('POST', '/api/forum/checkin', {}, tok(inv1.verify_token));
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('reward after active +30 available', r.d.earnings.available_points === 30 && r.d.rewards_granted_now === 1);
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('reward not double granted', r.d.earnings.total_points === 30);

    /* same-device invitee not counted */
    const inv2 = await edu('同设备', 'i2@xx.edu.cn', 'aaaa1111bbbb2222');
    await call('POST', '/api/forum/invite/redeem', { code }, tok(inv2.verify_token));
    await call('POST', '/api/forum/checkin', {}, tok(inv2.verify_token));
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('same device invite not rewarded', r.d.earnings.total_points === 30 && r.d.stats.verified === 1);

    /* self invite blocked */
    r = await call('POST', '/api/forum/invite/redeem', { code }, tok(amb.verify_token));
    ok('self invite blocked', r.status === 422);

    /* resource download earnings */
    r = await call('POST', '/api/forum/resources',
      { title: '高数真题整理', cat: '真题', desc: '历年真题', link: 'https://example.com/a.pdf', cost: 0 },
      tok(amb.verify_token));
    const rid = r.d.resource && r.d.resource.resource_id;
    ok('resource shared', r.status === 201 && Boolean(rid));
    await call('POST', '/api/forum/resources/' + rid + '/download', {}, tok(inv1.verify_token));
    r = await call('GET', '/api/forum/earnings', null, tok(amb.verify_token));
    ok('resource download earning entry', r.d.earnings.entries.some(e => e.source === 'resource_download' && e.points === 2));
    ok('ledger total consistent', r.d.earnings.total_points ===
      r.d.earnings.pending_points + r.d.earnings.available_points + r.d.earnings.paid_points);

    r = await call('GET', '/api/forum/ambassador/leaderboard');
    ok('leaderboard aggregate', r.d.ambassadors.some(a => a.school === 'XX大学' && a.verified === 1));
    r = await call('GET', '/api/admin/earnings', null, adm);
    ok('admin earnings ledger', r.d.totals.available_points >= 32);
    r = await call('POST', '/api/forum/ambassador/quit', {}, tok(amb.verify_token));
    ok('quit ambassador', r.status === 200);
    r = await call('GET', '/api/forum/ambassador/me', null, tok(amb.verify_token));
    ok('earnings kept after quit', r.d.earnings.total_points === 32);
  } finally { srv.kill(); }
  console.log('ambassador: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
