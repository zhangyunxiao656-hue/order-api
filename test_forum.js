'use strict';
/* forum test v2: school strong-verify + stickers/voice/groups/dm, memory db */
const { spawn } = require('child_process');
const port = 3217, base = 'http://127.0.0.1:' + port;
let pass = 0, fail = 0;
function ok(name, cond) { console.log((cond ? 'PASS ' : 'FAIL ') + name); cond ? pass++ : fail++; }
async function call(method, path, body, ip, headers) {
  const r = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': ip || '1.2.3.4' }, headers || {}),
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const proofImg=n=>'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(200,n)]).toString('base64');
const tok = t => ({ 'X-Forum-Token': t });
const voice = 'data:audio/webm;base64,' + Buffer.from('fake-voice-bytes').toString('base64');
(async () => {
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: Object.assign({}, process.env,
    { PORT: String(port), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ADMIN_TOKEN: 'test-admin', FORUM_TEST_CODE: '123456' }) });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await call('GET', '/health'); if (h.d.ok) {
      ok('health forum features', h.d.features.includes('forum-verify') && h.d.features.includes('forum-groups') && h.d.features.includes('forum-dm')); break; } }
      catch (e) {} await new Promise(r => setTimeout(r, 100)); }

    /* strong verify gates */
    let r = await call('POST', '/api/forum/posts', { nickname: '路人', school: '清华大学', title: '随便写学校', text: '能发吗' });
    ok('unverified cannot post fake school', r.status === 401 && r.d.need_verify === true);
    r = await call('POST', '/api/forum/verify/start', { nickname: '小明', school: 'XX大学', edu_email: 'xm@qq.com' });
    ok('non-edu email rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/start', { nickname: '小明', school: '随便', edu_email: 'xm@xx.edu.cn' });
    ok('fake school name rejected', r.status === 422);
    r = await call('POST', '/api/forum/verify/start', { nickname: '小明', school: 'XX大学', edu_email: 'xm@xx.edu.cn' });
    ok('edu code sent', r.status === 200);
    r = await call('POST', '/api/forum/verify/confirm', { nickname: '小明', school: 'XX大学', edu_email: 'xm@xx.edu.cn', code: '000000' });
    ok('wrong code rejected', r.status === 401);
    r = await call('POST', '/api/forum/verify/confirm', { nickname: '小明', school: 'XX大学', edu_email: 'xm@xx.edu.cn', code: '123456' });
    ok('edu verify approved + token', r.status === 201 && r.d.status === 'approved' && r.d.verify_token);
    const t1 = r.d.verify_token, u1 = r.d.verify_id;
    r = await call('GET', '/api/forum/verify/status', null, null, tok(t1));
    ok('verify status approved', r.d.status === 'approved' && r.d.school === 'XX大学');

    /* student card pending -> admin approve */
    r = await call('POST', '/api/forum/verify/apply', { nickname: '小红', school: 'XX大学', card_no: '20240001' ,proof_type:'学生证',proof_image:proofImg(37)});
    ok('student card pending', r.status === 201 && r.d.status === 'pending');
    const t2 = r.d.verify_token, v2 = r.d.verify_id;
    r = await call('POST', '/api/forum/posts', { scope: 'all', title: '待审发帖', text: '内容' }, null, tok(t2));
    ok('pending cannot post', r.status === 403 && r.d.verify_status === 'pending');
    r = await call('GET', '/api/admin/forum/verifications', null, null, { 'X-Admin-Token': 'test-admin' });
    ok('admin sees pending masked', r.d.verifications.some(v => v.verify_id === v2 && v.card_last4 === '0001' && !JSON.stringify(v).includes('20240001')));
    r = await call('POST', '/api/admin/forum/verifications/' + v2 + '/approve', {}, null, { 'X-Admin-Token': 'test-admin' });
    ok('admin approve', r.status === 200 && r.d.status === 'approved');
    r = await call('POST', '/api/forum/verify/apply', { nickname: '冒充', school: 'XX大学', card_no: '20240001' ,proof_type:'学生证',proof_image:proofImg(44)});
    ok('duplicate card rejected', r.status === 409);

    /* third user other school */
    await call('POST', '/api/forum/verify/start', { nickname: '阿强', school: 'YY中学', edu_email: 'aq@yy.edu.cn' });
    r = await call('POST', '/api/forum/verify/confirm', { nickname: '阿强', school: 'YY中学', edu_email: 'aq@yy.edu.cn', code: '123456' });
    const t3 = r.d.verify_token, u3 = r.d.verify_id;
    ok('third user verified', r.status === 201);

    /* posts: school forced from verification, sticker + voice */
    r = await call('POST', '/api/forum/posts', { nickname: '假名', school: '清华大学', scope: 'all', category: '学习', title: '高数怎么复习', text: '求方法' }, '10.1.2.3', tok(t1));
    ok('post school forced verified', r.status === 201 && r.d.post.school === 'XX大学' && r.d.post.nickname === '小明' && r.d.post.verified === true);
    const pid = r.d.post.post_id;
    r = await call('POST', '/api/forum/posts', { scope: 'school', title: '同校帖', sticker: 'laugh' }, '9.9.9.9', tok(t2));
    ok('sticker post', r.status === 201 && r.d.post.sticker === 'laugh');
    r = await call('POST', '/api/forum/posts', { scope: 'lan', title: '宿舍局域帖', voice_data: voice, voice_dur: 5 }, '10.1.2.99', tok(t3));
    ok('voice post', r.status === 201 && r.d.post.voice_dur === 5 && r.d.post.voice_data.startsWith('data:audio/'));
    const lanPid = r.d.post.post_id;
    r = await call('POST', '/api/forum/posts', { title: '坏语音', voice_data: 'data:text/html;base64,PHNjcmlwdD4=' }, null, tok(t1));
    ok('bad voice mime rejected', r.status === 422);
    r = await call('POST', '/api/forum/posts', { title: '坏表情', sticker: 'nope' }, null, tok(t1));
    ok('bad sticker rejected', r.status === 422);

    r = await call('GET', '/api/forum/posts?scope=all');
    ok('big forum only all-scope', r.d.posts.filter(x=>!x.seed).length === 1 && r.d.posts.some(x=>x.post_id===pid) && !r.d.posts.some(x=>x.title==='同校帖'||x.title==='宿舍局域帖'));
    r = await call('GET', '/api/forum/posts?scope=school&school=' + encodeURIComponent('XX大学'));
    ok('school board same school', r.d.posts.length === 1 && r.d.posts[0].title === '同校帖');
    r = await call('GET', '/api/forum/posts?scope=lan', null, '10.1.2.200');
    ok('lan same /24 visible', r.d.posts.length === 1 && r.d.posts[0].post_id === lanPid);
    r = await call('GET', '/api/forum/posts/' + lanPid, null, '8.8.8.8');
    ok('lan detail forbidden other net', r.status === 403);
    r = await call('POST', '/api/forum/posts/' + pid + '/replies', { text: '先刷真题', sticker: 'study' }, '5.5.5.5', tok(t3));
    ok('reply verified own school', r.status === 201 && r.d.reply.school === 'YY中学' && r.d.reply.sticker === 'study');
    r = await call('POST', '/api/forum/posts/' + pid + '/replies', { text: '未认证回复' });
    ok('unverified reply blocked', r.status === 401);
    r = await call('GET', '/api/forum/posts/' + pid);
    ok('detail replies + views', r.d.post.reply_count === 1 && r.d.post.views >= 1);
    r = await call('GET', '/api/forum/schools');
    ok('schools aggregate', r.d.schools.some(s => s.school === 'XX大学' && s.posts === 2));
    r = await call('GET', '/api/forum/me', null, '10.1.2.7', tok(t1));
    ok('me verified no ip leak', r.d.verified === true && r.d.school === 'XX大学' && !JSON.stringify(r.d).includes('10.1.2'));

    /* groups */
    r = await call('POST', '/api/forum/groups', { name: '高数互助群', intro: '一起刷题' }, null, tok(t1));
    ok('create group', r.status === 201 && r.d.group.joined === true);
    const gid = r.d.group.group_id;
    r = await call('GET', '/api/forum/groups/' + gid + '/messages', null, null, tok(t3));
    ok('non-member cannot read group', r.status === 403);
    r = await call('POST', '/api/forum/groups/' + gid + '/join', {}, null, tok(t3));
    ok('join group', r.status === 200 && r.d.member_count === 2);
    r = await call('POST', '/api/forum/groups/' + gid + '/messages', { text: '大家好', sticker: 'party' }, null, tok(t3));
    ok('group msg sticker', r.status === 201 && r.d.message.school === 'YY中学');
    r = await call('POST', '/api/forum/groups/' + gid + '/messages', { voice_data: voice, voice_dur: 3 }, null, tok(t1));
    ok('group msg voice', r.status === 201 && r.d.message.voice_dur === 3);
    r = await call('GET', '/api/forum/groups/' + gid + '/messages', null, null, tok(t1));
    ok('group messages list', r.d.messages.length === 2);
    r = await call('GET', '/api/forum/groups', null, null, tok(t1));
    ok('group list joined flag', r.d.groups[0].joined === true && r.d.groups[0].msg_count === 2);

    /* dm */
    r = await call('GET', '/api/forum/users', null, null, tok(t1));
    ok('users directory', r.d.users.some(u => u.user_id === u3 && u.school === 'YY中学') && !r.d.users.some(u => u.user_id === u1));
    r = await call('POST', '/api/forum/dm', { to_id: u3, text: '你好，私聊一下' }, null, tok(t1));
    ok('dm send', r.status === 201 && r.d.message.mine === true);
    r = await call('POST', '/api/forum/dm', { to_id: u1, sticker: 'heart' }, null, tok(t3));
    ok('dm sticker reply', r.status === 201);
    r = await call('GET', '/api/forum/dm', null, null, tok(t1));
    ok('dm conversations unread', r.d.conversations.length === 1 && r.d.conversations[0].unread === 1 && r.d.conversations[0].school === 'YY中学');
    r = await call('GET', '/api/forum/dm/' + u3, null, null, tok(t1));
    ok('dm thread', r.d.messages.length === 2 && r.d.peer.nickname === '阿强');
    r = await call('GET', '/api/forum/dm', null, null, tok(t1));
    ok('dm unread cleared', r.d.conversations[0].unread === 0);
    r = await call('POST', '/api/forum/dm', { to_id: u3, text: '未认证私聊' });
    ok('unverified dm blocked', r.status === 401);

    r = await call('POST', '/api/forum/posts', { title: '代考', text: '联系我' }, null, tok(t1));
    ok('banned blocked', r.status === 422);
    r = await call('POST', '/api/admin/forum/' + pid + '/hide', {}, '1.1.1.1', { 'X-Admin-Token': 'test-admin' });
    ok('admin hide', r.status === 200);
    r = await call('GET', '/api/forum/posts?scope=all');
    ok('hidden gone', !r.d.posts.some(x=>x.post_id===pid));
    r = await call('GET', '/api/reviews');
    ok('reviews not polluted', r.d.reviews.length === 0);
  } finally { srv.kill(); }
  console.log(fail ? 'FAILURES ' + fail : 'ALL PASS ' + pass);
  process.exit(fail ? 1 : 0);
})();
