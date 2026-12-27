'use strict';
/* verify-proof + multi-party sheet + identity types, memory db, local only */
const { spawn } = require('child_process');
const port = 3242, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0, ipSeq = 0;
function ok(name, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + name); cond ? pass++ : fail++; }
async function call(method, path, body, ip, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign(
    { 'Content-Type': 'application/json', 'X-Forwarded-For': ip || ('9.9.' + Math.floor(++ipSeq/250) + '.' + (ipSeq % 250 + 1)) }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const tok = t => ({ 'X-Forum-Token': t });
const adm = { 'X-Admin-Token': 'test-admin' };
const proofImg = n => 'data:image/png;base64,' +
  Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(200, n)]).toString('base64');
async function eduUser(nick, school, email, identity) {
  await call('POST', '/api/forum/verify/start', { nickname: nick, school, edu_email: email });
  const r = await call('POST', '/api/forum/verify/confirm',
    { nickname: nick, school, edu_email: email, code: '123456', identity_type: identity || 'student_undergrad' });
  return r.d;
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
      ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) break; }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }

    /* proof gates */
    let r = await call('POST', '/api/forum/verify/apply', { nickname: '无图', school: 'XX大学', card_no: '20242001' });
    ok('no proof rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/apply', { nickname: '坏图', school: 'XX大学', card_no: '20242002',
      proof_type: '学生证', proof_image: 'data:image/png;base64,' + Buffer.from('notpng'.repeat(40)).toString('base64') });
    ok('bad image magic rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/apply', { nickname: '假年份', school: 'XX大学', card_no: '20990001',
      proof_type: '学生证', proof_image: proofImg(21) });
    ok('insane card year rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/apply', { nickname: '冒充官方', school: 'XX大学', card_no: '20242003',
      identity_type: 'official', proof_type: '学生证', proof_image: proofImg(22) });
    ok('official self-apply rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/apply', { nickname: '商家冒充学生', school: 'XX大学', card_no: '20242004',
      identity_type: 'merchant', proof_type: '学生证', proof_image: proofImg(23) });
    ok('merchant with student proof rejected', r.status === 422);

    /* sponsor setup: two approved same-school */
    const s1 = await eduUser('担保甲', 'XX大学', 's1@xx.edu.cn');
    const s2 = await eduUser('担保乙', 'XX大学', 's2@xx.edu.cn');
    ok('sponsors approved', Boolean(s1.verify_id && s2.verify_id));

    /* pending proof user with multi-sponsor + phash + device */
    r = await call('POST', '/api/forum/verify/apply', { nickname: '待核验', school: 'XX大学', card_no: '20242010',
      proof_type: '校园卡', proof_image: proofImg(31), proof_phash: '0123456789abcdef',
      device_hash: 'abcdef0123456789', sponsor_ids: [s1.verify_id, s2.verify_id] });
    ok('proof pending (sponsor not auto-pass)', r.status === 201 && r.d.status === 'pending');
    const tp = r.d.verify_token, vp = r.d.verify_id;
    r = await call('POST', '/api/forum/posts', { title: '待核验发帖', text: 'x' }, null, tok(tp));
    ok('pending cannot post', r.status === 403);
    r = await call('POST', '/api/forum/groups', { name: '待核验群' }, null, tok(tp));
    ok('pending cannot group', r.status === 403);
    r = await call('POST', '/api/forum/dm', { to_id: s1.verify_id, text: 'hi' }, null, tok(tp));
    ok('pending cannot dm', r.status === 403);
    r = await call('POST', '/api/forum/resources', { title: '待核验资料', desc: 'x', link: 'https://example.com/a' }, null, tok(tp));
    ok('pending cannot share resource', r.status === 403);
    r = await call('GET', '/api/forum/trial', null, null, tok(tp));
    ok('pending no free week', r.status === 403);
    r = await call('GET', '/api/forum/verify/status', null, null, tok(tp));
    const sheet = r.d.verify_sheet || {};
    ok('sheet parties many', (sheet.parties || []).length >= 12);
    ok('sheet weak signal no auto pass', String(sheet.auto_pass_basis || '').includes('弱信号'));
    ok('sheet multi sponsor party', (sheet.parties || []).some(p => p.party === '同校多人担保' && p.conclusion === '一致'));
    ok('sheet total score present', typeof sheet.total_score === 'number');

    /* same image reuse cross account */
    r = await call('POST', '/api/forum/verify/apply', { nickname: '复用图', school: 'XX大学', card_no: '20242011',
      proof_type: '校园卡', proof_image: proofImg(31) });
    ok('same proof image reuse rejected', r.status === 409);
    /* similar phash different image -> sheet conflict */
    r = await call('POST', '/api/forum/verify/apply', { nickname: '相似图', school: 'XX大学', card_no: '20242012',
      proof_type: '学生证', proof_image: proofImg(32), proof_phash: '0123456789abcdee' });
    const vSim = r.d.verify_id;
    ok('similar phash pending', r.status === 201);
    r = await call('GET', '/api/admin/forum/verifications', null, null, adm);
    const simRow = (r.d.verifications || []).find(v => v.verify_id === vSim);
    ok('admin sheet phash conflict', simRow && simRow.verify_sheet.parties
      .some(p => p.party === '图片感知相似' && p.conclusion === '冲突'));
    ok('admin list no proof image body', !JSON.stringify(r.d).includes('data:image'));
    ok('admin checklist present', simRow && (simRow.checklist || []).length >= 3);

    /* proof image admin-only, deleted after approve, full open + free week */
    r = await call('GET', '/api/admin/forum/verifications/' + vp + '/proof', null, null, tok(tp));
    ok('normal user cannot see proof', r.status === 403);
    r = await call('GET', '/api/admin/forum/verifications/' + vp + '/proof', null, null, adm);
    ok('admin sees proof', r.status === 200 && String(r.d.proof_image || '').startsWith('data:image'));
    r = await call('POST', '/api/admin/forum/verifications/' + vp + '/approve', {}, null, adm);
    ok('admin approve proof user', r.status === 200 && r.d.status === 'approved');
    r = await call('GET', '/api/admin/forum/verifications/' + vp + '/proof', null, null, adm);
    ok('proof deleted after approve', r.status === 404);
    r = await call('POST', '/api/forum/posts', { scope: 'campus', category: '校园', title: '通过后校内帖', text: '大家好' }, null, tok(tp));
    ok('approved campus post + badge', r.status === 201 && String(r.d.post.badge || '').includes('XX大学'));
    r = await call('GET', '/api/forum/trial', null, null, tok(tp));
    ok('approved free week', r.status === 200 && r.d.trial && r.d.trial.active === true);

    /* reject then resubmit same person */
    r = await call('POST', '/api/admin/forum/verifications/' + vSim + '/reject', { reason: '图不清' }, null, adm);
    ok('admin reject', r.status === 200);
    r = await call('GET', '/api/admin/forum/verifications/' + vSim + '/proof', null, null, adm);
    ok('proof deleted after reject', r.status === 404);
    r = await call('POST', '/api/forum/verify/apply', { nickname: '相似图', school: 'XX大学', card_no: '20242012',
      proof_type: '学生证', proof_image: proofImg(33) });
    ok('resubmit after reject', r.status === 201 && r.d.status === 'pending');

    /* freeze + unfreeze */
    r = await call('POST', '/api/admin/forum/verifications/' + vp + '/freeze', { reason: '举报冒充' }, null, adm);
    ok('freeze approved', r.status === 200 && r.d.status === 'frozen');
    r = await call('POST', '/api/forum/posts', { title: '冻结发帖', text: 'x' }, null, tok(tp));
    ok('frozen cannot post', r.status === 403);
    await call('POST', '/api/admin/forum/verifications/' + vp + '/approve', {}, null, adm);
    r = await call('POST', '/api/forum/posts', { title: '解冻发帖', text: 'x' }, null, tok(tp));
    ok('unfrozen can post', r.status === 201);

    /* identities: visitor / merchant / parent / freshman / alumni */
    r = await call('POST', '/api/forum/verify/visitor', { nickname: '路过看看' });
    ok('visitor approved no school', r.status === 201 && r.d.badge === '访客' && !r.d.school);
    const tv = r.d.verify_token;
    r = await call('POST', '/api/forum/posts', { scope: 'campus', title: '访客校内', text: 'x' }, null, tok(tv));
    ok('visitor cannot campus post', r.status === 403);
    r = await call('POST', '/api/forum/posts', { scope: 'all', title: '访客大论坛帖', text: '大家好' }, null, tok(tv));
    ok('visitor can post all + badge', r.status === 201 && r.d.post.badge === '访客');
    r = await call('POST', '/api/forum/dm', { to_id: s1.verify_id, text: 'hi' }, null, tok(tv));
    ok('visitor cannot dm', r.status === 403);

    r = await call('POST', '/api/forum/verify/apply', { nickname: '校园小店', school: 'XX大学', card_no: '91310000MA1',
      identity_type: 'merchant', proof_type: '营业执照', proof_image: proofImg(41) });
    const vm = r.d.verify_id, tm = r.d.verify_token;
    ok('merchant pending', r.status === 201);
    await call('POST', '/api/admin/forum/verifications/' + vm + '/approve', {}, null, adm);
    r = await call('POST', '/api/forum/posts', { scope: 'campus', title: '商家校内广告', text: 'x' }, null, tok(tm));
    ok('merchant cannot campus post', r.status === 403);
    r = await call('POST', '/api/forum/posts', { scope: 'all', category: '二手', title: '商家二手帖', text: '出售' }, null, tok(tm));
    ok('merchant post ad flag + badge', r.status === 201 && r.d.post.ad === true &&
      String(r.d.post.badge || '').includes('商家'));
    r = await call('GET', '/api/forum/trial', null, null, tok(tm));
    ok('merchant no free week', r.status === 200 && !(r.d.trial && r.d.trial.active));

    r = await call('POST', '/api/forum/verify/apply', { nickname: '新生家长', school: 'XX大学', card_no: '20242020',
      identity_type: 'parent', proof_type: '录取通知书', proof_image: proofImg(42) });
    const vpar = r.d.verify_id, tpar = r.d.verify_token;
    await call('POST', '/api/admin/forum/verifications/' + vpar + '/approve', {}, null, adm);
    r = await call('POST', '/api/forum/posts', { scope: 'campus', title: '家长校内帖', text: 'x' }, null, tok(tpar));
    ok('parent cannot campus post (not student)', r.status === 403);
    r = await call('GET', '/api/forum/verify/status', null, null, tok(tpar));
    ok('parent badge', String(r.d.badge || '').includes('家长'));

    r = await call('POST', '/api/forum/verify/apply', { nickname: '准新生一', school: 'XX大学', card_no: '20262001',
      identity_type: 'freshman', proof_type: '录取通知书', proof_image: proofImg(43) });
    const vf = r.d.verify_id, tf = r.d.verify_token;
    await call('POST', '/api/admin/forum/verifications/' + vf + '/approve', {}, null, adm);
    r = await call('GET', '/api/forum/trial', null, null, tok(tf));
    ok('freshman free week', r.status === 200 && r.d.trial.active === true);

    /* identity change student -> alumni */
    r = await call('POST', '/api/forum/verify/identity-change',
      { to: 'alumni', proof_type: '毕业证', proof_image: proofImg(44) }, null, tok(tp));
    ok('identity change pending', r.status === 200 && r.d.identity_pending === 'alumni');
    await call('POST', '/api/admin/forum/verifications/' + vp + '/approve', {}, null, adm);
    r = await call('GET', '/api/forum/verify/status', null, null, tok(tp));
    ok('now alumni badge', r.d.identity_type === 'alumni' && String(r.d.badge || '').includes('校友'));

    /* extras */
    r = await call('GET', '/api/forum/onboarding', null, null, tok(s1.verify_token));
    ok('onboarding steps', r.status === 200 && r.d.total === 5);
    r = await call('GET', '/api/forum/school-heat');
    ok('school heat aggregate', r.status === 200 && (r.d.schools || []).some(x => x.school === 'XX大学' && x.members >= 3));
    r = await call('GET', '/api/forum/faq?q=' + encodeURIComponent('免费'));
    ok('faq search', r.status === 200 && r.d.faq.length >= 1);
    r = await call('GET', '/api/admin/anti-cheat', null, null, adm);
    ok('anti-cheat admin', r.status === 200 && 'device_reuse' in r.d);
    r = await call('GET', '/api/admin/dashboard', null, null, adm);
    ok('dashboard split metrics', r.status === 200 && r.d.verified >= 3 && 'revenue_yuan' in r.d);
    r = await call('GET', '/api/admin/dashboard');
    ok('dashboard admin only 401', r.status === 401);
  } finally { srv.kill(); }
  console.log('verify_proof: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
