// Avatar: profile save/refresh, formats, forum sync, frontend CSP/accept
const { spawn } = require('child_process'); const fs = require('fs'); const path = require('path');
const PORT = 3207, BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(c ? 'ok' : 'FAIL', n); };
async function call(m, p, b, t, fh) {
  const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json',
    ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(fh ? { 'X-Forum-Token': fh } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
(async () => {
  const me = fs.readFileSync(path.join(__dirname, '../site/me.html'), 'utf8');
  const forum = fs.readFileSync(path.join(__dirname, '../site/forum.html'), 'utf8');
  ok('me CSP allows blob preview', me.includes("img-src 'self' data: blob:"));
  ok('me accept all images+heic', me.includes('accept="image/*,.heic'));
  ok('me onerror chinese heic hint', me.includes('HEIC原图') && me.includes('img.onerror'));
  ok('me autosave on select', me.includes('头像已选好，正在保存'));
  ok('me large photo compress 256', me.includes('var size=256'));
  ok('forum avatar render', forum.includes('author_avatar') && forum.includes('avatarHtml'));
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env: { ...process.env, PORT: String(PORT), SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' } });
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch (e) {} await new Promise(r => setTimeout(r, 200)); }
    const h = await call('GET', '/health');
    ok('health avatar-upload-fix', (h.d.features || []).includes('avatar-upload-fix'));
    const u = await call('POST', '/api/auth/register', { email: 'ava@example.com', password: 'password123' });
    const av = 'data:image/jpeg;base64,' + Buffer.alloc(30000, 7).toString('base64');
    const save = await call('POST', '/api/auth/profile', { nickname: '头像测试', avatar: av }, u.d.token);
    ok('avatar save 200', save.status === 200 && save.d.user.avatar === av);
    const me2 = await call('GET', '/api/auth/me', null, u.d.token);
    ok('avatar refresh persists', me2.d.user.avatar === av);
    const gif = await call('POST', '/api/auth/profile', { avatar: 'data:image/gif;base64,R0lGODlhAQABAAAAADs=' }, u.d.token);
    ok('gif avatar accepted', gif.status === 200);
    await call('POST', '/api/auth/profile', { avatar: av }, u.d.token);
    const bad = await call('POST', '/api/auth/profile', { avatar: 'https://evil.example/x.png' }, u.d.token);
    ok('external avatar rejected chinese', bad.status === 422 && /HEIC/.test(bad.d.detail));
    const big = await call('POST', '/api/auth/profile', { avatar: 'data:image/jpeg;base64,' + 'A'.repeat(200000) }, u.d.token);
    ok('oversize avatar rejected', big.status === 422);
    const u2 = await call('POST', '/api/auth/register', { email: 'ava2@example.com', password: 'password123' });
    const save2 = await call('POST', '/api/auth/profile', { nickname: '第二人', avatar: av }, u2.d.token);
    ok('second user profile no conflict', save2.status === 200);
    const vis = await call('POST', '/api/forum/verify/visitor', { nickname: '头像访客' });
    ok('visitor ok', vis.status === 201);
    const post = await call('POST', '/api/forum/posts', { title: '头像同步测试帖', text: '看头像', scope: 'all' }, u.d.token, vis.d.verify_token);
    ok('forum post carries avatar', post.status === 201 && post.d.post.author_avatar === av);
    console.log(pass + '/' + (pass + fail) + (fail ? ' FAIL' : ' ALL PASS'));
    process.exitCode = fail ? 1 : 0;
  } finally { srv.kill(); }
})();
