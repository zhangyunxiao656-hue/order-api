'use strict';
/* security-hardening-v2 attack tests, memory db, local only */
const { spawn } = require('child_process');
const port = 3241, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0;
function ok(name, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + name); cond ? pass++ : fail++; }
async function call(method, path, body, ip, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': ip || '9.9.9.9' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})), h: r.headers };
}
const tok = t => ({ 'X-Forum-Token': t });
const proofImg = n => 'data:image/png;base64,' +
  Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(200, n)]).toString('base64');
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
      ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456', PAY_NOTIFY_SECRET: 'test-notify' }) });
  try {
    let h;
    for (let i = 0; i < 50; i++) { try { h = await call('GET', '/health'); if (h.d.ok) break; }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    ok('health security features', h.d.features.includes('security-hardening-v2') &&
      h.d.features.includes('verify-proof') && h.d.features.includes('identity-types'));
    ok('security headers', h.h.get('x-content-type-options') === 'nosniff' &&
      (h.h.get('content-security-policy') || '').includes("default-src 'none'") &&
      h.h.get('x-frame-options') === 'DENY');
    ok('health no provider list dup', !('mail_providers' in h.d));

    /* wrong-secret brute force guard */
    let last;
    for (let i = 0; i < 25; i++) last = await call('GET', '/api/orders', null, '8.8.8.8', { 'X-Admin-Token': 'wrong' + i });
    ok('admin brute force 429', last.status === 429);
    let r = await call('GET', '/api/orders', null, '8.8.8.8', { 'X-Admin-Token': 'test-admin' });
    ok('correct admin still works same IP', r.status === 200);
    for (let i = 0; i < 25; i++) last = await call('POST', '/api/pay/alipay-notify',
      { amount: 1 }, '7.7.7.7', { 'X-Notify-Secret': 'wrong' + i });
    ok('pay notify brute force 429', last.status === 429);

    /* auth: long password, change-password revokes other sessions */
    r = await call('POST', '/api/auth/register', { email: 'a@test.cn', password: 'x'.repeat(200) });
    ok('overlong password rejected', r.status === 422);
    await call('POST', '/api/auth/register', { email: 'a@test.cn', password: 'secret123' });
    const l1 = await call('POST', '/api/auth/login', { email: 'a@test.cn', password: 'secret123' });
    const l2 = await call('POST', '/api/auth/login', { email: 'a@test.cn', password: 'secret123' });
    ok('two sessions', Boolean(l1.d.token && l2.d.token));
    r = await call('POST', '/api/auth/change-password',
      { old_password: 'secret123', new_password: 'secret456' }, null, { Authorization: 'Bearer ' + l1.d.token });
    ok('change password ok', r.status === 200);
    r = await call('GET', '/api/auth/me', null, null, { Authorization: 'Bearer ' + l2.d.token });
    ok('other session revoked', r.status === 401);
    r = await call('GET', '/api/auth/me', null, null, { Authorization: 'Bearer ' + l1.d.token });
    ok('current session kept', r.status === 200);

    /* order IDOR + state machine */
    r = await call('POST', '/api/orders', { subject: '简历制作', service_type: '简历制作', contact: 'wx-test-1', requirements: '需要一份求职简历成品，含完整排版、经历润色和投递版本' });
    const oid = r.d.order_id;
    ok('order created', Boolean(oid));
    r = await call('GET', '/api/orders/' + oid + '?contact=wrong-contact');
    ok('order wrong contact status-only', !r.d.order && !JSON.stringify(r.d).includes('wx-test-1'));
    r = await call('POST', '/api/orders/' + oid + '/accept', { contact: 'wx-test-1' });
    ok('accept from wrong state blocked', r.status === 409 || r.status === 422);

    /* admin reviews only real reviews */
    await call('POST', '/api/forum/verify/apply', { nickname: '审一', school: 'XX大学',
      card_no: '20241001', proof_type: '学生证', proof_image: proofImg(11) });
    r = await call('GET', '/api/admin/reviews', null, null, { 'X-Admin-Token': 'test-admin' });
    ok('admin reviews no internal rows', r.status === 200 &&
      !JSON.stringify(r.d).includes('token_hash') && !JSON.stringify(r.d).includes('proof_image'));

    /* file upload validation */
    r = await call('POST', '/api/orders/' + oid + '/files',
      { kind: 'delivery', name: 'evil.svg', mime: 'image/svg+xml', data_base64: '!!!not-base64!!!' }, null, { 'X-Admin-Token': 'test-admin' });
    ok('bad base64 upload rejected', r.status === 422);
    r = await call('POST', '/api/orders/' + oid + '/files',
      { kind: 'delivery', name: 'run.ps1', mime: 'text/plain', data_base64: Buffer.from('xxxx').toString('base64') }, null, { 'X-Admin-Token': 'test-admin' });
    ok('script extension rejected', r.status === 422);

    /* forum: reserved nickname, self-points, slim list, resource link */
    await call('POST', '/api/forum/verify/start', { nickname: '管理员', school: 'XX大学', edu_email: 'adm@xx.edu.cn' });
    r = await call('POST', '/api/forum/verify/confirm',
      { nickname: '管理员', school: 'XX大学', edu_email: 'adm@xx.edu.cn', code: '123456' });
    ok('reserved forum nickname rejected', r.status === 422);
    await call('POST', '/api/forum/verify/start', { nickname: '小安', school: 'XX大学', edu_email: 'an@xx.edu.cn' });
    r = await call('POST', '/api/forum/verify/confirm',
      { nickname: '小安', school: 'XX大学', edu_email: 'an@xx.edu.cn', code: '123456' });
    const t1 = r.d.verify_token;
    r = await call('POST', '/api/forum/posts', { scope: 'all', category: '学习', title: '安全测试帖', text: '内容',
      voice_data: 'data:audio/webm;base64,' + Buffer.from('v'.repeat(500)).toString('base64'), voice_dur: 3 }, null, tok(t1));
    const pid = r.d.post.post_id;
    ok('post created', r.status === 201);
    r = await call('GET', '/api/forum/posts?scope=all');
    const listed = (r.d.posts || []).find(p => p.post_id === pid);
    ok('list slim no voice base64', listed && !listed.voice_data && listed.has_voice === true);
    const me1 = await call('GET', '/api/forum/me', null, null, tok(t1));
    await call('POST', '/api/forum/posts/' + pid + '/like', {}, null, tok(t1));
    const me2 = await call('GET', '/api/forum/me', null, null, tok(t1));
    const pts = x => (x.d.level && x.d.level.points) || x.d.points || 0;
    ok('self-like no points', pts(me2) === pts(me1));
    r = await call('POST', '/api/forum/resources', { title: '坏链接资料', cat: '笔记', desc: 'x', link: '//evil.example/x' }, null, tok(t1));
    ok('protocol-relative resource link rejected', r.status === 422);

    /* probe private/bad IP no external call, no misjudge */
    r = await call('GET', '/api/forum/verify/probe', null, '192.168.1.5');
    ok('private IP probe no school', r.status === 200 && !r.d.suggested_school);
    r = await call('GET', '/api/forum/verify/probe', null, 'not-an-ip');
    ok('bad IP probe safe', r.status === 200 && !r.d.suggested_school);

    /* body size + bad json shape */
    r = await call('POST', '/api/forum/posts', ['array'], null, tok(t1));
    ok('array body rejected', r.status === 400 || r.status === 422);
  } finally { srv.kill(); }
  console.log('security_v2: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
