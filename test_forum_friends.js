'use strict';
/* forum friends test: request/accept/reject/list/follow/profile/feed/moment/block, memory db */
const { spawn } = require('child_process');
const port = 3227, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0;
function ok(name, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + name); cond ? pass++ : fail++; }
async function call(method, path, body, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': '1.2.3.4' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const tok = t => ({ 'X-Forum-Token': t });
async function mkUser(nick, school, email) {
  await call('POST', '/api/forum/verify/start', { nickname: nick, school, edu_email: email });
  const r = await call('POST', '/api/forum/verify/confirm', { nickname: nick, school, edu_email: email, code: '123456' });
  return { token: r.d.verify_token, id: r.d.verify_id, status: r.status };
}
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health');
      if (h.d.ok) { ok('health friends feature', h.d.features.includes('forum-friends-v1')); break; } }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }

    const A = await mkUser('阿明', 'XX大学', 'am@xx.edu.cn');
    const B = await mkUser('小雪', 'XX大学', 'xx@xx.edu.cn');
    const C = await mkUser('大强', 'YY大学', 'dq@yy.edu.cn');
    ok('3 users verified', A.status === 201 && B.status === 201 && C.status === 201);

    let r = await call('POST', '/api/forum/profile', { bio: '计算机大二，找高数搭子', tags: '高数 篮球 考研' }, tok(A.token));
    ok('profile bio/tags saved', r.status === 200 && r.d.profile.bio.includes('高数搭子') && r.d.profile.tags.length === 3);

    r = await call('GET', '/api/forum/discover', null, tok(A.token));
    ok('discover same-school first', r.d.users.length === 2 && r.d.users[0].user_id === B.id && r.d.same_school === 1);
    ok('discover card fields', r.d.users[0].relation === 'none' && 'level' in r.d.users[0] && 'followers' in r.d.users[0]);

    r = await call('POST', '/api/forum/friends/request', { to_id: A.id }, tok(A.token));
    ok('cannot friend self', r.status === 422);
    r = await call('POST', '/api/forum/friends/request', { to_id: B.id, message: '同校的，加个好友' }, tok(A.token));
    ok('friend request sent', r.status === 201 && r.d.relation === 'outgoing');
    r = await call('POST', '/api/forum/friends/request', { to_id: B.id }, tok(A.token));
    ok('duplicate request idempotent', r.status === 200 && r.d.relation === 'outgoing');
    r = await call('GET', '/api/forum/friends', null, tok(B.token));
    ok('incoming list + message', r.d.counts.incoming === 1 && r.d.incoming[0].request_message.includes('同校'));
    r = await call('POST', '/api/forum/friends/respond', { from_id: B.id, action: 'accept' }, tok(A.token));
    ok('requester cannot self-accept', r.status === 404);
    r = await call('POST', '/api/forum/friends/respond', { from_id: A.id, action: 'accept' }, tok(B.token));
    ok('accept friend', r.status === 200 && r.d.relation === 'friend');
    r = await call('GET', '/api/forum/friends', null, tok(A.token));
    ok('friend list both sides', r.d.counts.friends === 1 && r.d.friends[0].user_id === B.id);

    /* reject path */
    r = await call('POST', '/api/forum/friends/request', { to_id: A.id }, tok(C.token));
    ok('C requests A', r.status === 201);
    r = await call('POST', '/api/forum/friends/respond', { from_id: C.id, action: 'reject' }, tok(A.token));
    ok('reject friend', r.status === 200 && r.d.relation === 'none');
    r = await call('GET', '/api/forum/friends', null, tok(C.token));
    ok('rejected not in list', r.d.counts.friends === 0 && r.d.counts.outgoing === 0);

    /* mutual request auto-accept */
    await call('POST', '/api/forum/friends/request', { to_id: C.id }, tok(B.token));
    r = await call('POST', '/api/forum/friends/request', { to_id: B.id }, tok(C.token));
    ok('mutual request auto friend', r.status === 200 && r.d.relation === 'friend');

    /* follow */
    r = await call('POST', '/api/forum/follow', { user_id: B.id }, tok(A.token));
    ok('follow', r.status === 200 && r.d.following === true && r.d.followers === 1);
    r = await call('POST', '/api/forum/follow', { user_id: B.id }, tok(A.token));
    ok('unfollow toggle', r.d.following === false && r.d.followers === 0);
    await call('POST', '/api/forum/follow', { user_id: B.id }, tok(A.token));

    /* moments + feed */
    r = await call('POST', '/api/forum/moments', { text: '今天图书馆占到座了' }, tok(B.token));
    ok('post moment', r.status === 201 && r.d.moment.text.includes('图书馆'));
    const mid = r.d.moment.moment_id;
    r = await call('POST', '/api/forum/moments/' + mid + '/like', {}, tok(A.token));
    ok('like moment', r.d.likes === 1 && r.d.liked === true);
    await call('POST', '/api/forum/posts', { title: '小雪的帖子', text: '求组队', scope: 'all', category: '交流' }, tok(B.token));
    await call('POST', '/api/forum/moments', { text: '陌生人动态不应进好友流' }, tok(C.token));
    r = await call('GET', '/api/forum/feed?scope=friends', null, tok(A.token));
    ok('friends feed has moment+post, no stranger', r.d.items.some(i => i.kind === 'moment') &&
      r.d.items.some(i => i.kind === 'post') && !JSON.stringify(r.d).includes('陌生人动态'));
    r = await call('GET', '/api/forum/feed?scope=all');
    ok('all feed public', r.status === 200 && r.d.total >= 3);
    r = await call('GET', '/api/forum/feed?scope=friends');
    ok('friends feed needs verify', r.status === 401);

    /* profile page */
    r = await call('GET', '/api/forum/profile/' + B.id, null, tok(A.token));
    ok('profile relation/counts/posts/moments', r.d.profile.relation === 'friend' &&
      r.d.profile.followers === 1 && r.d.posts.length === 1 && r.d.moments.length === 1 &&
      Array.isArray(r.d.profile.badges) && r.d.profile.level_detail);
    r = await call('GET', '/api/forum/profile/nope');
    ok('profile 404', r.status === 404);

    /* policy same_school */
    await call('POST', '/api/forum/profile', { friend_policy: 'same_school' }, tok(A.token));
    r = await call('POST', '/api/forum/friends/request', { to_id: A.id }, tok(C.token));
    ok('same-school policy blocks outsider', r.status === 403);
    await call('POST', '/api/forum/profile', { friend_policy: 'everyone' }, tok(A.token));

    /* dm still works between friends; block stops dm+request */
    r = await call('POST', '/api/forum/dm', { to_id: B.id, text: '好友你好' }, tok(A.token));
    ok('dm friend', r.status === 201);
    r = await call('POST', '/api/forum/friends/block', { user_id: C.id }, tok(A.token));
    ok('block', r.d.blocked === true);
    r = await call('POST', '/api/forum/dm', { to_id: A.id, text: '在吗' }, tok(C.token));
    ok('blocked dm rejected', r.status === 403);
    r = await call('POST', '/api/forum/friends/request', { to_id: A.id }, tok(C.token));
    ok('blocked request rejected', r.status === 403);
    r = await call('GET', '/api/forum/discover', null, tok(A.token));
    ok('blocked hidden from discover', !r.d.users.some(u => u.user_id === C.id));
    r = await call('POST', '/api/forum/friends/block', { user_id: C.id }, tok(A.token));
    ok('unblock', r.d.blocked === false);

    /* remove friend */
    r = await call('POST', '/api/forum/friends/remove', { user_id: B.id }, tok(A.token));
    ok('remove friend', r.status === 200);
    r = await call('GET', '/api/forum/friends', null, tok(B.token));
    ok('removed both sides', !r.d.friends.some(u => u.user_id === A.id));

    /* notices */
    r = await call('GET', '/api/forum/notices', null, tok(B.token));
    ok('friend notices', r.d.notices.some(n => n.kind === 'friend_request') || r.d.notices.some(n => n.kind === 'follow'));
    r = await call('GET', '/api/forum/me', null, tok(A.token));
    ok('me friend_counts+bio', r.d.friend_counts && r.d.bio.includes('高数'));
    r = await call('GET', '/api/forum/users', null, tok(A.token));
    ok('users enriched relation', r.d.users.every(u => 'relation' in u));
  } finally { srv.kill(); }
  console.log('TOTAL pass=' + pass + ' fail=' + fail);
  process.exit(fail ? 1 : 0);
})();
