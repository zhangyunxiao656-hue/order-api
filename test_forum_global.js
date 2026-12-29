'use strict';
const { spawn } = require('child_process');
const port = 3219, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0;
function ok(n, c) { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; }
async function call(m, p, b, h) {
  const r = await fetch(base + p, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}),
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const tok = t => ({ 'X-Forum-Token': t });
async function mkUser(nick, school, email) {
  await call('POST', '/api/forum/verify/start', { nickname: nick, school, edu_email: email });
  const r = await call('POST', '/api/forum/verify/confirm', { nickname: nick, school, edu_email: email, code: '123456' });
  return r.d.verify_token;
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) {
      ok('features like/report/level', ['forum-like','forum-report','forum-bookmark','forum-level','forum-hot-sort'].every(f => h.d.features.includes(f))); break; } }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }
    const t1 = await mkUser('甲', 'XX大学', 'a@xx.edu.cn');
    const t2 = await mkUser('乙', 'XX大学', 'b@xx.edu.cn');
    const t3 = await mkUser('丙', 'YY中学', 'c@yy.edu.cn');
    const t4 = await mkUser('丁', 'YY中学', 'd@yy.edu.cn');
    let r = await call('POST', '/api/forum/posts', { scope: 'all', category: '学习', title: '精华候选帖', text: '内容', tags: ['高数', '考研', '宿舍', '多余'] }, tok(t1));
    ok('post tags capped 3', r.status === 201 && r.d.post.tags.length === 3 && r.d.post.likes === 0);
    const pid = r.d.post.post_id;
    r = await call('POST', '/api/forum/posts/' + pid + '/like', {}, tok(t2));
    ok('like toggle on', r.d.likes === 1 && r.d.liked === true);
    r = await call('POST', '/api/forum/posts/' + pid + '/like', {}, tok(t2));
    ok('like toggle off dedup', r.d.likes === 0 && r.d.liked === false);
    await call('POST', '/api/forum/posts/' + pid + '/like', {}, tok(t2));
    await call('POST', '/api/forum/posts/' + pid + '/like', {}, tok(t3));
    r = await call('POST', '/api/forum/posts/' + pid + '/bookmark', {}, tok(t2));
    ok('bookmark on', r.d.bookmarked === true);
    r = await call('GET', '/api/forum/bookmarks', null, tok(t2));
    ok('bookmark list', r.d.posts.length === 1 && r.d.posts[0].post_id === pid);
    r = await call('GET', '/api/forum/me', null, tok(t1));
    ok('level points from post+likes', r.d.level && r.d.level.points === 11 && r.d.level.level === 1);
    r = await call('POST', '/api/admin/forum/' + pid + '/pin', {}, { 'X-Admin-Token': 'test-admin' });
    ok('admin pin', r.d.pinned === true);
    r = await call('POST', '/api/admin/forum/' + pid + '/essence', {}, { 'X-Admin-Token': 'test-admin' });
    ok('admin essence', r.d.essence === true);
    r = await call('GET', '/api/forum/posts?scope=all&sort=essence');
    ok('essence sort filter', r.d.posts.every(x=>x.essence) && r.d.posts.some(x=>x.post_id===pid&&x.heat>0));
    r = await call('GET', '/api/forum/posts?scope=all&sort=hot&category=' + encodeURIComponent('学习'));
    ok('hot+category filter', r.d.posts.every(x=>x.category==='学习') && r.d.posts.some(x=>x.post_id===pid));
    r = await call('GET', '/api/forum/posts?scope=all&q=' + encodeURIComponent('考研'));
    ok('tag search', r.d.posts.some(x=>x.post_id===pid));
    /* report: 3 distinct reporters auto-hide */
    r = await call('POST', '/api/forum/posts', { scope: 'all', category: '闲聊', title: '广告帖', text: '广告内容' }, tok(t4));
    const bad = r.d.post.post_id;
    r = await call('POST', '/api/forum/posts/' + bad + '/report', { reason: '广告' }, tok(t1));
    ok('report 1', r.status === 201 && r.d.reports === 1 && r.d.hidden === false);
    r = await call('POST', '/api/forum/posts/' + bad + '/report', { reason: '广告' }, tok(t1));
    ok('report dedup same user', r.d.detail.includes('已举报'));
    await call('POST', '/api/forum/posts/' + bad + '/report', { reason: '广告' }, tok(t2));
    r = await call('POST', '/api/forum/posts/' + bad + '/report', { reason: '广告' }, tok(t3));
    ok('3 reports auto-hide', r.d.reports === 3 && r.d.hidden === true);
    r = await call('GET', '/api/forum/posts?scope=all');
    ok('hidden post gone from list', !r.d.posts.some(p => p.post_id === bad));
    r = await call('GET', '/api/admin/forum/reports', null, { 'X-Admin-Token': 'test-admin' });
    ok('admin report queue', r.d.reports.length === 3);
    r = await call('POST', '/api/forum/posts/' + pid + '/like', {});
    ok('unverified cannot like', r.status === 401);
  } finally { srv.kill(); }
  console.log('TOTAL pass=' + pass + ' fail=' + fail);
  process.exit(fail ? 1 : 0);
})();
