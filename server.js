'use strict';
/* 宝库商城订单 API 全量版 2026-12-26
   账号/订单/文件/评价：配 SUPABASE_URL+SUPABASE_SERVICE_ROLE_KEY 走 Supabase 持久化
   （建表 supabase-full.sql），未配退回内存仅本地测试，health.db 如实标明。
   后台：ADMIN_TOKEN 环境变量，请求头 X-Admin-Token。付款单签名：PAY_SIGN_SECRET。
   新单/到账通知：NOTIFY_WEBHOOK_URL（POST JSON，不含联系方式全文）。 */
const http = require('http');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const zlib = require('zlib');
const port = process.env.PORT || 3000;
const ALLOWED_DEFAULTS = ['https://zhangyunxiao656-hue.github.io','https://baoku.cc.cd','https://www.baoku.cc.cd','https://cn.baoku.cc.cd','https://strong-halva-4a24c3.netlify.app','https://dynamic-lamington-39d5b8.netlify.app','https://baoku-mirror.eurobase.dev'];
const ALLOWED = Array.from(new Set([...(process.env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean), ...ALLOWED_DEFAULTS]));
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const USE_SB = Boolean(SB_URL && SB_KEY);
const ADMIN = process.env.ADMIN_TOKEN || '';
const ADMIN_EMAILS = [...new Set([...String(process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean), 'zhangyunxiao656muse2@proton.me', 'xiaoba0i@muse.ai'])]; /* 小白商城管理员 2026-12-29 ZYX令开通, 2026-12-30补muse.ai登录邮箱, 注册仍需邮箱验证码 */
function roleOf(email) { return ADMIN_EMAILS.includes(String(email || '').toLowerCase()) ? 'admin' : 'user'; }
function publicUser(email, phone, profile) { const role = roleOf(email); const p = profile || {}; return { email, phone: phone || '', role,
  nickname: p.nickname || '', title: p.title || '', signature: p.signature || '', avatar: p.avatar || '',
  permissions: role === 'admin' ? ['orders', 'forum', 'admin'] : ['orders', 'forum'] }; }
const PROFILE_RESERVED = ['管理员', '官方', '宝库官方', '客服', '小黑', '小墨', '站长', 'admin'];
async function getProfile(email) {
  try { const rows = await listReviews(false);
    const r = rows.find(x => x.type === 'user_profile' && x.email === email);
    return r ? { nickname: r.nickname || '', title: r.title || '', signature: r.signature || '', avatar: r.avatar || '' } : {};
  } catch (e) { return {}; }
}
async function saveProfile(email, p) {
  await saveReview({ review_id: 'profile-' + sha(email).slice(0, 24), order_id: 'profile-' + sha(email).slice(0, 24), approved: false,
    type: 'user_profile', email, nickname: p.nickname || '', title: p.title || '',
    signature: p.signature || '', avatar: p.avatar || '', updatedAt: now() });
}
const SIGN_SECRET = process.env.PAY_SIGN_SECRET || '';
const WEBHOOK = process.env.NOTIFY_WEBHOOK_URL || '';
const NOTIFY_SECRET = process.env.PAY_NOTIFY_SECRET || process.env.NOTIFY_SECRET || '';
const MJ_KEY = process.env.MAILJET_API_KEY || '';
const MAIL_PROVIDER = (process.env.MAIL_PROVIDER || '').toLowerCase();
const AHA_KEY = process.env.AHASEND_API_KEY || '';
const AHA_ACCT = process.env.AHASEND_ACCOUNT_ID || '';
const BREVO_KEY = process.env.BREVO_API_KEY || '';
const MAILEROO_KEY = process.env.MAILEROO_API_KEY || '';
const ELASTIC_KEY = process.env.ELASTICEMAIL_API_KEY || '';
const SMTP2GO_KEY = process.env.SMTP2GO_API_KEY || '';
const MJ_SECRET = process.env.MAILJET_SECRET_KEY || process.env.MAILJET_API_SECRET || '';
const APPWRITE_ENDPOINT = (process.env.APPWRITE_ENDPOINT || '').replace(/\/+$/, '');
const APPWRITE_PROJECT = process.env.APPWRITE_PROJECT_ID || '';
const APPWRITE_ORIGIN = process.env.APPWRITE_ORIGIN || 'https://baoku.cc.cd';
const MAILTRAP_KEY = process.env.MAILTRAP_API_KEY || '';
const SENDPULSE_KEY = process.env.SENDPULSE_API_KEY || '';
const SENDPULSE_ID = process.env.SENDPULSE_CLIENT_ID || '';
const SENDPULSE_SECRET = process.env.SENDPULSE_CLIENT_SECRET || '';
const SENDGRID_KEY = process.env.SENDGRID_API_KEY || '';
const ZEPTO_KEY = process.env.ZEPTOMAIL_API_KEY || '';
const ZEPTO_HOST = process.env.ZEPTOMAIL_API_HOST || 'https://api.zeptomail.com';
const MAILERSEND_KEY = process.env.MAILERSEND_API_KEY || '';
const RESEND_KEY = process.env.RESEND_API_KEY || '';
const EMAILJS_SERVICE = process.env.EMAILJS_SERVICE_ID || '';
const EMAILJS_TEMPLATE = process.env.EMAILJS_TEMPLATE_ID || '';
const EMAILJS_PUBLIC = process.env.EMAILJS_PUBLIC_KEY || '';
const EMAILJS_PRIVATE = process.env.EMAILJS_PRIVATE_KEY || '';
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || process.env.SMTP_PASSWORD || '';
const SMTP_SECURE = process.env.SMTP_SECURE; // 1=implicit TLS(465) 0=plain/STARTTLS
const MAIL_FROM = process.env.MAIL_FROM || 'baoku@baoku.cc.cd';
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || '宝库';
const REQUIRE_EMAIL_CODE = process.env.REQUIRE_EMAIL_CODE === '1';
const MAIL_COOLDOWN_MS = Number(process.env.MAIL_CODE_COOLDOWN_MS || 30000); // 重发冷却，默认30s
const MAX_FILE = 3 * 1024 * 1024;

const mem = { users: new Map(), sessions: new Map(), orders: new Map(), files: new Map(), reviews: [] };
const payEvents = [];
let reviewsCache = { at: 0, rows: null }; let reviewsInflight = null; // payEvents below: recent alipay-notify attempts
function recordPayEvent(e){ payEvents.unshift(Object.assign({at:new Date().toISOString()},e)); if(payEvents.length>100)payEvents.length=100; }
let seq = 1;
setInterval(() => { const t = Date.now();
  for (const [k, v] of hits) { const a = v.filter(x => t - x < 60000); if (a.length) hits.set(k, a); else hits.delete(k); }
  for (const [k, v] of loginFails) { const a = v.filter(x => t - x < 600000); if (a.length) loginFails.set(k, a); else loginFails.delete(k); }
  for (const [k, v] of mailCodes) if (v.exp < t - 86400000) mailCodes.delete(k);
}, 300000).unref();
const hits = new Map();
const loginFails = new Map();
const trafficAgg = new Map(); // date -> {page:count, from:count} aggregate only // email -> [timestamps], 10 fails/10min locks
const LABELS = { pending_clarify: '待问清要求', quoted: '待付款', deposit_paid: '已付定金', in_progress: '制作中',
  preview: '待验收', revising: '修改中', accepted: '已验收', balance_paid: '已付尾款', unlocked: '已解锁交付',
  delivered: '已交付', cancelled: '已取消', refunded: '已退款', pay_expired: '付款超时已关闭',
  amount_mismatch: '金额不符待核对', disputed: '争议待处理' };
const PAY_LABELS = { free_week: '免费周免付', unpaid: '待付款', paid_unmatched: '已付待认单', matched: '已认单',
  amount_mismatch: '金额不符', late_paid: '迟付待人工对账', expired_closed: '超时关闭',
  disputed: '争议', refunded: '已退款' };
const SLOT_COOLDOWN_MS = 600000;

function cors(req, res) {
  const o = req.headers.origin || '';
  if (ALLOWED.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Token,Authorization,X-Notify-Secret,X-Forum-Token,X-Session-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}
function send(req, res, status, body) {
  cors(req, res);
  let payload = Buffer.from(JSON.stringify(body));
  const hdrs = {};
  /* perf: 列表类 JSON 18-22KB 无压缩是主要传输成本; 1KB-256KB 且客户端支持才 gzip,
     大文件 base64 不压缩避免同步阻塞事件循环 */
  if (payload.length > 1024 && payload.length < 262144 &&
      /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    payload = zlib.gzipSync(payload, { level: 6 });
    hdrs['Content-Encoding'] = 'gzip'; hdrs['Vary'] = 'Origin, Accept-Encoding';
  }
  hdrs['Content-Length'] = payload.length;
  res.writeHead(status, Object.assign(hdrs, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'X-Permitted-Cross-Domain-Policies': 'none', 'Cross-Origin-Opener-Policy': 'same-origin' }));
  res.end(payload);
}
function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
function now() { return new Date().toISOString(); }
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEq(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function rateLimited(req, limit, bucket) {
  const ip = (bucket || 'general') + '|' + clientIp(req);
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter(x => t - x < 60000);
  arr.push(t); hits.set(ip, arr);
  if (hits.size > 20000) { // bounded memory: evict oldest buckets, never reset all limits
    let n = hits.size - 15000;
    for (const k of hits.keys()) { if (n-- <= 0) break; hits.delete(k); }
  }
  return arr.length > (limit || 60);
}
/* wrong-secret brute force guard (admin token / pay notify secret):
   correct secret is never throttled; wrong guesses from one IP are capped. */
const secretFails = new Map();
function secretBruteBlocked(req, kind) {
  const key = kind + '|' + clientIp(req), t = Date.now();
  const arr = (secretFails.get(key) || []).filter(x => t - x < 600000);
  secretFails.set(key, arr);
  return arr.length >= 20;
}
function secretFailNote(req, kind) {
  const key = kind + '|' + clientIp(req), t = Date.now();
  const arr = (secretFails.get(key) || []).filter(x => t - x < 600000);
  arr.push(t); secretFails.set(key, arr);
  if (secretFails.size > 10000) { let n = secretFails.size - 8000;
    for (const k of secretFails.keys()) { if (n-- <= 0) break; secretFails.delete(k); } }
}
function readBody(req, res, limit, cb) {
  let d = '', over = false, bytes = 0;
  req.setEncoding('utf8');
  req.setTimeout(20000, () => { if (!over) { over = true; req.destroy(); } });
  const run = v => { try { const r = cb(v);
    if (r && r.catch) r.catch(e => { console.error('api error', e && e.message, 'status=' + (e && e.status != null ? e.status : '-'), 'table=' + ((e && e.table) || '-'));
      if (res && !res.headersSent) send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' }); });
  } catch (e) { console.error('api error', e && e.message, 'status=' + (e && e.status != null ? e.status : '-'), 'table=' + ((e && e.table) || '-'));
    if (res && !res.headersSent) send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' }); } };
  req.on('data', c => { bytes += Buffer.byteLength(c);
    if (bytes > limit && !over) { over = true; d = '';
      if (res && !res.headersSent) { res.on('finish', () => req.destroy());
        send(req, res, 413, { ok: false, detail: '提交内容太大，请减小后重试' }); }
      else req.destroy();
      return; }
    if (!over) d += c; });
  req.on('error', () => { if (!over) { over = true; run(null); } });
  req.on('end', () => { if (over) return; try { const v = d ? JSON.parse(d) : {};
    run(v && typeof v === 'object' && !Array.isArray(v) ? v : null); } catch (e) { run(null); } });
}
/* Serialize money-path mutations (order dedup/quote/paid/notify/redeem) so two
   concurrent callbacks cannot both match/issue on the same quoted order. */
async function refreshOrder(o, id) { const cur = await getOrder(id);
  if (cur && cur !== o) { for (const k of Object.keys(o)) delete o[k]; Object.assign(o, cur); } return o; }
let payChain = Promise.resolve();
function withPayLock(fn) { const run = () => fn(); const p = payChain.then(run, run);
  payChain = p.then(() => {}, () => {}); return p; }
function notify(event, order) {
  const item={event_id:'EV-'+sha(event+'|'+order.order_id+'|'+(order.version||1)).slice(0,16),delivery_id:'DL-'+crypto.randomBytes(6).toString('hex'),status:WEBHOOK?'pending':'no_webhook',attempts:0,payload:{event,order_id:order.order_id,status:order.status,pay_status:order.pay_status||null,subject:order.subject,amount:order.pay_amount||null,at:now()}};
  webhookQueue.unshift(item); if(webhookQueue.length>200)webhookQueue.length=200;
  if(WEBHOOK) deliverWebhook(item);
}

/* ---- Supabase REST ---- */
/* sb 错误统一带 status/table/op/code 进日志与 Error 属性，上层 catch 成 503 时
   不再只剩一句无细节的 message。只记 PostgREST 的 code/message（截断），
   不记 details 与请求行数据，避免把用户数据写进日志。 */
function sbErr(table, op, status, body) {
  const code = body && typeof body === 'object' ? String(body.code || '').slice(0, 40) : '';
  const msg = body && typeof body === 'object' ? String(body.message || '').slice(0, 200) : '';
  const e = new Error(table + ' ' + op + ' ' + status + (code ? ' ' + code : '') + (msg ? ': ' + msg : ''));
  e.status = status; e.table = table; e.op = op; e.code = code || null;
  console.error('sb error', JSON.stringify({ table, op, status, code: code || null, message: msg || null }));
  return e;
}
async function sb(path, opts) {
  try {
    const r = await fetch(SB_URL + '/rest/v1/' + path, Object.assign({ signal: AbortSignal.timeout(10000) }, opts, {
      headers: Object.assign({ apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json' }, (opts && opts.headers) || {}) }));
    const text = await r.text();
    let body = null; try { body = text ? JSON.parse(text) : null; } catch (e) {}
    return { status: r.status, body };
  } catch (e) { /* 网络/超时：无 HTTP status，记 0 并带 cause code，仍原样抛给上层 */
    if (!e.status) {
      e.status = 0; e.table = String(path).split('?')[0].slice(0, 60);
      e.op = (opts && opts.method) || 'GET';
      console.error('sb error', JSON.stringify({ table: e.table, op: e.op, status: 0,
        code: (e.cause && e.cause.code) || e.name || null,
        message: String(e.message || e).slice(0, 200) }));
    }
    throw e;
  }
}
async function sbUpsert(table, row, conflict) {
  const r = await sb(table + '?on_conflict=' + conflict, { method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
  if (r.status >= 300) throw sbErr(table, 'upsert', r.status, r.body);
}
async function sbSelect(table, query) {
  const r = await sb(table + '?' + query);
  if (r.status !== 200) throw sbErr(table, 'select', r.status, r.body);
  return Array.isArray(r.body) ? r.body : [];
}
/* health 真探 DB：轻量 select limit=1，3s 超时，结果缓存 30s 且并发合并，
   健康检查高频打也不会把 Supabase 打爆；失败结果同样缓存，恢复最迟 30s 后可见。
   内存模式是本地有意配置，不算故障（db_ok=true, db_ms=0）。 */
let dbProbeCache = { at: 0, result: null };
let dbProbeInflight = null;
async function probeDb() {
  if (!USE_SB) return { db_ok: true, db_ms: 0, db_status: null, db_error: null };
  if (dbProbeCache.result && Date.now() - dbProbeCache.at < 30000) return dbProbeCache.result;
  if (dbProbeInflight) return dbProbeInflight;
  dbProbeInflight = (async () => {
    const t0 = Date.now(); let result;
    try {
      const r = await sb('shop_orders?select=order_id&limit=1', { signal: AbortSignal.timeout(3000) });
      const ms = Date.now() - t0;
      if (r.status === 200) result = { db_ok: true, db_ms: ms, db_status: 200, db_error: null };
      else {
        const code = r.body && typeof r.body === 'object' ? String(r.body.code || '').slice(0, 40) : '';
        console.error('health db probe fail', JSON.stringify({ status: r.status, code: code || null, ms }));
        result = { db_ok: false, db_ms: ms, db_status: r.status,
          db_error: 'http_' + r.status + (code ? '_' + code : '') };
      }
    } catch (e) {
      result = { db_ok: false, db_ms: Date.now() - t0, db_status: 0,
        db_error: e && e.name === 'TimeoutError' ? 'timeout' : 'network' };
    }
    dbProbeCache = { at: Date.now(), result };
    return result;
  })();
  try { return await dbProbeInflight; } finally { dbProbeInflight = null; }
}

/* ---- users / sessions ---- */
function hashPassAsync(p, salt) { return new Promise((resolve, reject) =>
  crypto.scrypt(p, salt, 64, (e, k) => e ? reject(e) : resolve(k.toString('hex')))); }
async function getUser(email) {
  if (!USE_SB) return mem.users.get(email) || null;
  const rows = await sbSelect('shop_users', 'email=eq.' + encodeURIComponent(email) + '&select=email,salt,password_hash,phone');
  const r = rows[0];
  return r ? { email: r.email, salt: r.salt, hash: r.password_hash, phone: r.phone || '' } : null;
}
async function createUser(email, salt, hash, phone, ip) {
  if (!USE_SB) { if (mem.users.has(email)) return false;
    mem.users.set(email, { email, salt, hash, phone, register_ip: ip || null, last_login_ip: ip || null,
      created_at: now(), last_login_at: now() }); return true; }
  const base = { email, salt, password_hash: hash, phone: phone || null };
  let r = await sb('shop_users', { method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ ...base, register_ip: ip || null, last_login_ip: ip || null,
      last_login_at: new Date().toISOString() }) });
  if (r.status === 400) // IP columns not migrated yet: register must not break, auth_ip record still stores IP
    r = await sb('shop_users', { method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(base) });
  if (r.status === 409) return false;
  if (r.status !== 201) throw new Error('create user ' + r.status);
  return true;
}
async function recordAuthIp(email, ip, kind) {
  // Every register/login appends one event: same user on dynamic IPs keeps full history.
  const at = now();
  try {
    await saveReview({ review_id: 'authip-' + sha(email + '|' + kind + '|' + at + '|' + crypto.randomBytes(6).toString('hex')).slice(0, 32),
      order_id: 'authip-' + sha(email).slice(0, 16), approved: false, type: 'auth_ip',
      email, ip: ip || null, kind, createdAt: at });
  } catch (e) { console.error('recordAuthIp', e.message); }
  if (!USE_SB) { const u = mem.users.get(email);
    if (u) { if (kind === 'register' && !u.register_ip) u.register_ip = ip || null;
      u.last_login_ip = ip || null; u.last_login_at = at; } return; }
  const patch = { last_login_ip: ip || null, last_login_at: new Date().toISOString() };
  if (kind === 'register') patch.register_ip = ip || null;
  await sb('shop_users?email=eq.' + encodeURIComponent(email), { method: 'PATCH',
    headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) }).catch(() => {});
}
async function adminUsers() {
  let users = [];
  if (USE_SB) {
    users = await sbSelect('shop_users',
      'select=email,phone,created_at,last_login_at,register_ip,last_login_ip&order=created_at.desc&limit=5000')
      .catch(() => null);
    if (!users) users = await sbSelect('shop_users',
      'select=email,phone,created_at,last_login_at&order=created_at.desc&limit=5000').catch(() => []);
  } else users = [...mem.users.values()].map(u => ({ email: u.email, phone: u.phone || null,
    created_at: u.created_at || null, last_login_at: u.last_login_at || null,
    register_ip: u.register_ip || null, last_login_ip: u.last_login_ip || null }));
  const events = (await listReviews(false).catch(() => []))
    .filter(r => r.type === 'auth_ip')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const byEmail = {};
  events.forEach(e => { (byEmail[e.email] = byEmail[e.email] || []).push(
    { ip: e.ip || null, kind: e.kind || 'login', at: e.createdAt }); });
  return users.map(u => { const hist = byEmail[u.email] || [];
    const reg = hist.filter(h => h.kind === 'register').slice(-1)[0];
    return { email: u.email, phone: u.phone || null, created_at: u.created_at || null,
      last_login_at: u.last_login_at || (hist[0] && hist[0].at) || null,
      register_ip: u.register_ip || (reg && reg.ip) || null,
      last_login_ip: u.last_login_ip || (hist[0] && hist[0].ip) || null,
      ip_history: hist, ip_count: new Set(hist.map(h => h.ip).filter(Boolean)).size }; });
}
async function updateUser(email, patch) {
  if (!USE_SB) { Object.assign(mem.users.get(email) || {}, patch); return; }
  const body = {};
  if (patch.salt) body.salt = patch.salt;
  if (patch.hash) body.password_hash = patch.hash;
  if (patch.phone !== undefined) body.phone = patch.phone || null;
  await sb('shop_users?email=eq.' + encodeURIComponent(email), { method: 'PATCH',
    headers: { Prefer: 'return=minimal' }, body: JSON.stringify(body) });
}
async function createSession(token, email) {
  const exp = Date.now() + 30 * 864e5;
  if (!USE_SB) { mem.sessions.set(sha(token), { email, exp }); return; }
  const r = await sb('shop_sessions', { method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ token_hash: sha(token), email, expires_at: new Date(exp).toISOString() }) });
  if (r.status !== 201) throw new Error('create session ' + r.status);
}
async function authUser(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/, '') || String(req.headers['x-session-token'] || '');
  if (!t) return null;
  if (!USE_SB) { const e = mem.sessions.get(sha(t)); return e && e.exp > Date.now() ? e.email : null; }
  try {
    const rows = await sbSelect('shop_sessions', 'token_hash=eq.' + sha(t) + '&select=email,expires_at');
    const r = rows[0];
    return r && new Date(r.expires_at).getTime() > Date.now() ? r.email : null;
  } catch (e) { return null; }
}
async function dropSession(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
  if (!t) return;
  if (!USE_SB) { mem.sessions.delete(sha(t)); return; }
  await sb('shop_sessions?token_hash=eq.' + sha(t), { method: 'DELETE' }).catch(() => {});
}
function isAdminToken(req) { return Boolean(ADMIN) && safeEq(req.headers['x-admin-token'] || '', ADMIN); }
function isAdmin(req) { return isAdminToken(req) || Boolean(req._adminSession); }
const adminAudit = [];
function auditAdmin(req, result) {
  const e = { at: now(), method: req.method, path: String(req.url || '').split('?')[0],
    via: req._adminSession ? 'session' : (req.headers['x-admin-token'] ? 'token' : 'none'),
    email: req._adminEmail || null, result };
  adminAudit.unshift(e); if (adminAudit.length > 200) adminAudit.pop();
  console.log('admin-audit', JSON.stringify(e));
}
/* 管理员登录合并：登录会话邮箱在 ADMIN_EMAILS 内即 role=admin，自动有后台权限，不再手填令牌。
   令牌保留作备用通道。逐接口仍走 isAdmin/denyAdmin，不靠前端隐藏。 */
async function resolveAdminSession(req) {
  if (req._adminResolved) return;
  req._adminResolved = true;
  if (!req.headers.authorization) return;
  const email = await authUser(req);
  req._authEmail = email || null;
  if (email && roleOf(email) === 'admin') { req._adminSession = true; req._adminEmail = email; }
}
function denyAdmin(req, res) {
  auditAdmin(req, req._authEmail ? 'forbidden' : 'unauthorized');
  if (req._authEmail) return send(req, res, 403, { ok: false, detail: '当前账号无管理员权限' });
  return send(req, res, 401, { ok: false, detail: '未登录或令牌不对，请先登录管理员账号' });
}
async function dropAllSessions(email) {
  if (!USE_SB) { for (const [k, v] of mem.sessions) if (v.email === email) mem.sessions.delete(k); return; }
  await sb('shop_sessions?email=eq.' + encodeURIComponent(email), { method: 'DELETE' }).catch(() => {});
}
async function dropOtherSessions(req, email) {
  const keep = sha(String(req.headers.authorization || '').replace(/^Bearer\s+/, ''));
  if (!USE_SB) { for (const [k, v] of mem.sessions) if (v.email === email && k !== keep) mem.sessions.delete(k); return; }
  await sb('shop_sessions?email=eq.' + encodeURIComponent(email) + '&token_hash=neq.' + keep,
    { method: 'DELETE' }).catch(() => {});
}

/* ---- email verification codes (Mailjet; 审核通过+配 MAILJET_API_KEY/SECRET 后真发) ----
   限频：同邮箱同用途 60 秒冷却、每天最多 5 封；码 6 位、5 分钟过期、错 5 次作废、只存哈希。
   码存内存：单实例够用，重启后未用码失效需重发（不存明文、不进日志）。 */
const mailCodes = new Map(); // email|purpose -> {hash,salt,exp,attempts,lastSent,day,count}
/* 发码提速：自有域名事务通道优先（SPF/DKIM 齐、收件方少过滤、队列快），
   Appwrite 免费 OTP 队列慢只作兜底。失败通道熔断，避免每个用户都先等它失败。 */
const mailStats = { last_at: null, last_ms: null, last_provider: null, sends: 0, fails: 0 };
const mailDownUntil = new Map();
function mailProviders() {
  const all = []; const add = (n, c) => { if (c && !all.includes(n)) all.push(n); };
  if (MAIL_PROVIDER) add(MAIL_PROVIDER, true);
  add('ahasend', AHA_KEY && AHA_ACCT);
  add('mailjet', MJ_KEY && MJ_SECRET);
  add('brevo', BREVO_KEY);
  add('maileroo', MAILEROO_KEY);
  add('smtp2go', SMTP2GO_KEY);
  add('zeptomail', ZEPTO_KEY);
  add('mailtrap', MAILTRAP_KEY);
  add('sendpulse', SENDPULSE_KEY || (SENDPULSE_ID && SENDPULSE_SECRET));
  add('sendgrid', SENDGRID_KEY);
  add('mailersend', MAILERSEND_KEY);
  add('resend', RESEND_KEY);
  add('elasticemail', ELASTIC_KEY);
  add('smtp', SMTP_HOST && SMTP_USER && SMTP_PASS);
  add('emailjs', EMAILJS_SERVICE && EMAILJS_TEMPLATE && EMAILJS_PUBLIC);
  add('appwrite', APPWRITE_ENDPOINT && APPWRITE_PROJECT);
  return all;
}
function mailProvider() { return mailProviders()[0] || ''; }
function warmMail() { // 预热首选通道 TLS 连接，与查用户并行，点发送时少一次握手
  const prov = mailProvider();
  const url = prov === 'appwrite' ? APPWRITE_ENDPOINT + '/health'
    : prov === 'mailjet' ? 'https://api.mailjet.com/'
    : prov === 'brevo' ? 'https://api.brevo.com/' : '';
  if (url) fetch(url, { signal: AbortSignal.timeout(3000) }).catch(() => {});
}
function mailConfigured() { return Boolean(mailProvider()); }
async function mailPost(url, headers, payload, name, timeoutMs) {
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs || 6000),
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify(payload) });
  const body = await r.text();
  let j = null; try { j = JSON.parse(body); } catch (e) {}
  const failed = j && (j.failed > 0 || (j.failures && j.failures.length) || j.success === false || j.result === false || j.error || (j.errors && j.errors.length));
  if (!r.ok || failed) throw new Error(name + ' ' + r.status + ' ' + body.slice(0, 200));
  return true;
}

/* 宝库品牌验证码邮件：黑金配色与网站一致，表格+内联样式兼容 QQ/163/Gmail/Outlook。
   Appwrite 免费默认模板不可定制（自定义需自有 SMTP），只作兜底；自有通道一律发这封。 */
function escHtml(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function mailHtml(title, code, minutes, note) {
  const spaced = String(code).split('').join(' ');
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark"><title>' + escHtml(title) + '</title></head>' +
    '<body style="margin:0;padding:0;background:#0d0b10;">' +
    '<div style="display:none;max-height:0;overflow:hidden;">宝库验证码 ' + escHtml(code) + '，' + minutes + ' 分钟内有效，请勿告诉任何人。</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0d0b10;padding:32px 12px;">' +
    '<tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#141118;border:1px solid #3a2f1c;border-radius:20px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Microsoft YaHei\',sans-serif;">' +
    '<tr><td style="padding:30px 34px 6px;text-align:center;">' +
    '<div style="font-size:30px;font-weight:800;letter-spacing:8px;color:#e6c887;">宝 库</div>' +
    '<div style="margin-top:6px;font-size:12px;letter-spacing:3px;color:#9a8c70;">BAOKU · 校园论坛与成品制作</div></td></tr>' +
    '<tr><td style="padding:20px 34px 0;text-align:center;">' +
    '<div style="font-size:19px;font-weight:700;color:#f5efe4;">' + escHtml(title) + '</div>' +
    '<div style="margin-top:10px;font-size:14px;line-height:1.7;color:#cbbfa5;">' + escHtml(note) + '</div></td></tr>' +
    '<tr><td style="padding:24px 34px 4px;" align="center">' +
    '<div style="display:inline-block;background:#191307;border:1px solid #c9a45c;border-radius:14px;padding:16px 22px;font-size:32px;font-weight:800;letter-spacing:6px;white-space:nowrap;color:#f2d9a0;">' + escHtml(spaced) + '</div>' +
    '<div style="margin-top:14px;font-size:13px;color:#9a8c70;">验证码 ' + minutes + ' 分钟内有效 · 请勿告诉任何人</div></td></tr>' +
    '<tr><td style="padding:22px 34px 30px;text-align:center;">' +
    '<a href="https://baoku.cc.cd" style="display:inline-block;background:#e6c887;color:#191307;text-decoration:none;font-size:14px;font-weight:700;border-radius:999px;padding:11px 30px;">打开宝库 baoku.cc.cd</a>' +
    '<div style="margin-top:20px;font-size:12px;line-height:1.7;color:#77694f;">不是你本人操作，请忽略这封邮件，你的账号不会受影响。<br>宝库不会向你索要验证码，谨防冒充客服诈骗。</div>' +
    '</td></tr></table>' +
    '<div style="margin-top:16px;font-size:12px;color:#5c5342;font-family:-apple-system,\'PingFang SC\',\'Microsoft YaHei\',sans-serif;">宝库 · baoku.cc.cd</div>' +
    '</td></tr></table></body></html>';
}
async function sendMail(to, subject, text, provOverride, timeoutMs, html) {
  const from = MAIL_FROM, name = MAIL_FROM_NAME, prov = provOverride || mailProvider();
  if (prov === 'ahasend') return mailPost(
    'https://api.ahasend.com/v2/accounts/' + AHA_ACCT + '/messages',
    { Authorization: 'Bearer ' + AHA_KEY },
    { from: { email: from, name }, recipients: [{ email: to }], subject, text_content: text, html_content: html || undefined }, prov, timeoutMs);
  if (prov === 'maileroo') return mailPost('https://smtp.maileroo.com/api/v2/emails',
    { 'X-Api-Key': MAILEROO_KEY },
    { from: { address: from, display_name: name }, to: [{ address: to }], subject, plain: text, html: html || undefined }, prov, timeoutMs);
  if (prov === 'brevo') return mailPost('https://api.brevo.com/v3/smtp/email',
    { 'api-key': BREVO_KEY },
    { sender: { email: from, name }, to: [{ email: to }], subject, textContent: text, htmlContent: html || undefined }, prov, timeoutMs);
  if (prov === 'elasticemail') return mailPost('https://api.elasticemail.com/v4/emails/transactional',
    { 'X-ElasticEmail-ApiKey': ELASTIC_KEY },
    { Recipients: { To: [to] }, Content: { From: name + ' <' + from + '>', Subject: subject,
      Body: [{ ContentType: 'PlainText', Content: text }].concat(html ? [{ ContentType: 'HTML', Content: html }] : []) } }, prov, timeoutMs);
  if (prov === 'smtp2go') return mailPost('https://api.smtp2go.com/v3/email/send',
    { 'X-Smtp2go-Api-Key': SMTP2GO_KEY },
    { sender: name + ' <' + from + '>', to: [to], subject, text_body: text, html_body: html || undefined }, prov, timeoutMs);
  if (prov === 'mailjet') return mailPost('https://api.mailjet.com/v3.1/send',
    { Authorization: 'Basic ' + Buffer.from(MJ_KEY + ':' + MJ_SECRET).toString('base64') },
    { Messages: [{ From: { Email: from, Name: name }, To: [{ Email: to }], Subject: subject, TextPart: text, HTMLPart: html || undefined }] }, prov, timeoutMs);
  if (prov === 'mailtrap') return mailPost('https://send.api.mailtrap.io/api/send',
    { Authorization: 'Bearer ' + MAILTRAP_KEY },
    { from: { email: from, name }, to: [{ email: to }], subject, text, html: html || undefined }, prov, timeoutMs);
  if (prov === 'sendpulse') {
    let token = SENDPULSE_KEY;
    if (!token) {
      const r = await fetch('https://api.sendpulse.com/oauth/access_token', { method: 'POST', signal: AbortSignal.timeout(timeoutMs || 6000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials', client_id: SENDPULSE_ID, client_secret: SENDPULSE_SECRET }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.access_token) throw new Error('sendpulse oauth ' + r.status);
      token = j.access_token;
    }
    return mailPost('https://api.sendpulse.com/smtp/emails', { Authorization: 'Bearer ' + token },
      { email: { subject, text, html: Buffer.from(html || ('<p>' + text + '</p>')).toString('base64'),
        from: { name, email: from }, to: [{ email: to }] } }, prov, timeoutMs);
  }
  if (prov === 'sendgrid') return mailPost('https://api.sendgrid.com/v3/mail/send',
    { Authorization: 'Bearer ' + SENDGRID_KEY },
    { personalizations: [{ to: [{ email: to }] }], from: { email: from, name }, subject,
      content: [{ type: 'text/plain', value: text }].concat(html ? [{ type: 'text/html', value: html }] : []) }, prov, timeoutMs);
  if (prov === 'zeptomail') return mailPost(ZEPTO_HOST.replace(/\/+$/, '') + '/v1.1/email',
    { Authorization: 'Zoho-enczapikey ' + ZEPTO_KEY },
    { from: { address: from, name }, to: [{ email_address: { address: to } }], subject, textbody: text, htmlbody: html || undefined }, prov, timeoutMs);
  if (prov === 'mailersend') return mailPost('https://api.mailersend.com/v1/email',
    { Authorization: 'Bearer ' + MAILERSEND_KEY },
    { from: { email: from, name }, to: [{ email: to }], subject, text, html: html || undefined }, prov, timeoutMs);
  if (prov === 'resend') return mailPost('https://api.resend.com/emails',
    { Authorization: 'Bearer ' + RESEND_KEY },
    { from: name + ' <' + from + '>', to: [to], subject, text, html: html || undefined }, prov, timeoutMs);
  if (prov === 'emailjs') return mailPost('https://api.emailjs.com/api/v1.0/email/send', {},
    Object.assign({ service_id: EMAILJS_SERVICE, template_id: EMAILJS_TEMPLATE, user_id: EMAILJS_PUBLIC,
      template_params: { to_email: to, email: to, subject, message: text, html: html || '', from_name: name } },
      EMAILJS_PRIVATE ? { accessToken: EMAILJS_PRIVATE } : {}), prov, timeoutMs);
  if (prov === 'smtp') return smtpSend(to, subject, text, timeoutMs, html);
  throw new Error('no mail provider configured');
}
/* Generic SMTP (465 implicit TLS / 587 STARTTLS / plain for local test SMTP_SECURE=0).
   Unlocks Gmail app-password, Zoho, SendPulse/ZeptoMail/Mailtrap SMTP credentials. */
function smtpSend(to, subject, text, timeoutMs, html) {
  return new Promise((resolve, reject) => {
    const secure = SMTP_SECURE != null ? SMTP_SECURE === '1' : SMTP_PORT === 465;
    let sock = secure ? tls.connect(SMTP_PORT, SMTP_HOST, { servername: SMTP_HOST })
                      : net.connect(SMTP_PORT, SMTP_HOST);
    let buf = '', step = 0, upgraded = secure;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('smtp timeout')); }, timeoutMs || 8000);
    const done = err => { clearTimeout(timer); try { sock.end(); } catch (e) {} err ? reject(err) : resolve(true); };
    const cmd = c => sock.write(c + '\r\n');
    const b64 = v => Buffer.from(String(v)).toString('base64');
    const wrap = v => b64(v).replace(/(.{76})/g, '$1\r\n');
    const bd = 'baoku_' + crypto.randomBytes(8).toString('hex');
    const mime = 'From: =?UTF-8?B?' + b64(MAIL_FROM_NAME) + '?= <' + MAIL_FROM + '>\r\nTo: <' + to +
      '>\r\nSubject: =?UTF-8?B?' + b64(subject) + '?=\r\nMIME-Version: 1.0\r\n' +
      (html
        ? 'Content-Type: multipart/alternative; boundary="' + bd + '"\r\n\r\n' +
          '--' + bd + '\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + wrap(text) + '\r\n' +
          '--' + bd + '\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + wrap(html) + '\r\n' +
          '--' + bd + '--\r\n.\r\n'
        : 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + wrap(text) + '\r\n.\r\n');
    function onData(d) {
      buf += d.toString();
      let m;
      while ((m = buf.match(/^(\d{3}) ([^\r\n]*)\r\n/))) {
        const code = Number(m[1]); buf = buf.slice(m[0].length);
        if (code >= 400) return done(new Error('smtp ' + code + ' ' + m[2].slice(0, 120)));
        if (step === 0) { step = 1; cmd('EHLO baoku.cc.cd'); }
        else if (step === 1) {
          if (!upgraded && SMTP_SECURE !== '0') { step = 2; cmd('STARTTLS'); }
          else { step = 3; cmd('AUTH LOGIN'); }
        } else if (step === 2) {
          sock.removeListener('data', onData);
          sock = tls.connect({ socket: sock, servername: SMTP_HOST }, () => { upgraded = true; step = 1; buf = ''; sock.on('data', onData); cmd('EHLO baoku.cc.cd'); });
          sock.on('error', done);
        } else if (step === 3) { step = 4; cmd(b64(SMTP_USER)); }
        else if (step === 4) { step = 5; cmd(b64(SMTP_PASS)); }
        else if (step === 5) { step = 6; cmd('MAIL FROM:<' + MAIL_FROM + '>'); }
        else if (step === 6) { step = 7; cmd('RCPT TO:<' + to + '>'); }
        else if (step === 7) { step = 8; cmd('DATA'); }
        else if (step === 8) { step = 9; sock.write(mime); }
        else if (step === 9) { step = 10; cmd('QUIT'); }
        else if (step === 10) return done(null);
      }
    }
    sock.on('data', onData);
    sock.on('error', done);
  });
}
/* Appwrite Cloud Email OTP: no sending domain / no card; Appwrite mails the 6-digit
   code itself, we only keep the returned token id and verify via sessions/token. */
async function appwriteSendCode(email) {
  const r = await fetch(APPWRITE_ENDPOINT + '/account/tokens/email', { method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', 'X-Appwrite-Project': APPWRITE_PROJECT, Origin: APPWRITE_ORIGIN },
    body: JSON.stringify({ userId: 'u' + crypto.randomBytes(10).toString('hex'), email }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !(j.$id || j.userId)) throw new Error('appwrite send ' + r.status);
  return j.$id || j.userId;
}
async function appwriteVerify(tokenId, code) {
  for (const body of [{ tokenId, secret: String(code || '').trim() }, { userId: tokenId, secret: String(code || '').trim() }]) {
    const r = await fetch(APPWRITE_ENDPOINT + '/account/sessions/token', { method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'X-Appwrite-Project': APPWRITE_PROJECT, Origin: APPWRITE_ORIGIN },
      body: JSON.stringify(body) });
    if (r.ok) return true;
    if (r.status !== 400) return false;
  }
  return false;
}
function codeKey(email, purpose) { return email + '|' + purpose; }
async function verifyCode(email, purpose, code) {
  const rec = mailCodes.get(codeKey(email, purpose));
  if (!rec) return false;
  if (rec.attempts >= 5) { mailCodes.delete(codeKey(email, purpose)); return false; }
  rec.attempts++;
  const c = String(code || '').trim(), t = Date.now();
  const cands = [rec, rec.prev].filter(r => r && r.exp >= t);
  for (const r of cands) // 新码、旧码（慢到）都有效；自有码与 Appwrite 码都验
    if (r.hash && r.salt && safeEq(sha(r.salt + ':' + c), r.hash)) { mailCodes.delete(codeKey(email, purpose)); return true; }
  for (const r of cands)
    if (r.appwriteToken && await appwriteVerify(r.appwriteToken, c)) { mailCodes.delete(codeKey(email, purpose)); return true; }
  return false;
}
/* 统一发码：按 mailProviders 顺序试，单通道 4s 超时自动切下一个；
   旧码保留为 prev 继续有效。返回 {provider, ms, minutes}，全失败抛错。 */
async function sendVerification(email, purpose, subjectOf, bodyOf, opts) {
  const key = codeKey(email, purpose), prev = mailCodes.get(key), t = Date.now();
  const day = new Date().toISOString().slice(0, 10);
  const count = prev && prev.day === day ? prev.count : 0;
  const keep = prev && prev.exp > t
    ? { hash: prev.hash, salt: prev.salt, exp: prev.exp, appwriteToken: prev.appwriteToken } : null;
  const code = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(8).toString('hex');
  const provs = mailProviders();
  let lastErr = null;
  for (const prov of provs) {
    if (provs.length > 1 && (mailDownUntil.get(prov) || 0) > Date.now()) continue;
    const t0 = Date.now();
    try {
      let tokenId = null;
      if (prov === 'appwrite') tokenId = await appwriteSendCode(email);
      else await sendMail(email, subjectOf(code), bodyOf(code), prov, 4000,
        mailHtml((opts && opts.title) || '宝库验证码', code, 10, (opts && opts.note) || '你正在使用宝库，请输入下面的验证码完成验证。'));
      const ms = Date.now() - t0, minutes = prov === 'appwrite' ? 15 : 10;
      mailCodes.set(key, { hash: sha(salt + ':' + code), salt, appwriteToken: tokenId,
        exp: Date.now() + minutes * 60000, prev: keep, attempts: 0,
        lastSent: Date.now(), day, count: count + 1 });
      mailStats.last_at = new Date().toISOString(); mailStats.last_ms = ms;
      mailStats.last_provider = prov; mailStats.sends++;
      console.log('mail-send', prov, ms + 'ms', 'to-domain', email.split('@')[1] || '');
      return { provider: prov, ms, minutes };
    } catch (e) {
      lastErr = e; mailStats.fails++;
      mailDownUntil.set(prov, Date.now() + 600000); // 熔断 10 分钟
      console.error('mail-send fail', prov, Date.now() - t0 + 'ms', e.message);
    }
  }
  throw lastErr || new Error('no mail provider configured');
}

/* ---- orders / files / reviews (jsonb data 列) ---- */
async function saveOrder(o) {
  o.updatedAt = now();
  if (!USE_SB) { mem.orders.set(o.order_id, o); return; }
  await sbUpsert('shop_orders', { order_id: o.order_id, user_email: o.user_email, contact: o.contact,
    status: o.status, client_key: o.client_key || null, data: o, updated_at: o.updatedAt }, 'order_id');
}
async function getOrder(id) {
  if (!USE_SB) return mem.orders.get(id) || null;
  const rows = await sbSelect('shop_orders', 'order_id=eq.' + encodeURIComponent(id) + '&select=data');
  return rows[0] ? rows[0].data : null;
}
async function listOrders(filter) {
  if (!USE_SB) return Array.from(mem.orders.values()).filter(filter || (() => true))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const rows = await sbSelect('shop_orders', 'select=data&order=updated_at.desc&limit=500');
  return rows.map(r => r.data).filter(filter || (() => true));
}
async function saveFile(f) {
  if (!USE_SB) { mem.files.set(f.file_id, f); return; }
  await sbUpsert('shop_files', { file_id: f.file_id, order_id: f.order_id, kind: f.kind, data: f }, 'file_id');
}
async function listFiles(orderId) {
  if (!USE_SB) return Array.from(mem.files.values()).filter(f => f.order_id === orderId);
  const rows = await sbSelect('shop_files', 'order_id=eq.' + encodeURIComponent(orderId) + '&select=data');
  return rows.map(r => r.data);
}
async function getFile(fid) {
  if (!USE_SB) return mem.files.get(fid) || null;
  const rows = await sbSelect('shop_files', 'file_id=eq.' + encodeURIComponent(fid) + '&select=data');
  return rows[0] ? rows[0].data : null;
}
async function saveReview(r) {
  reviewsCache = { at: 0, rows: null };
  if (!USE_SB) { const i=mem.reviews.findIndex(x=>x.review_id===r.review_id); if(i>=0)mem.reviews[i]=r; else mem.reviews.push(r); return; }
  try { await sbUpsert('shop_reviews', { review_id: r.review_id, order_id: r.order_id, approved: r.approved, data: r }, 'review_id'); }
  catch (e) { /* shop_reviews.order_id may FK/unique-block forum rows whose order_id is a verify/post id */
    console.error('saveReview fallback', e && e.message);
    await sbUpsert('shop_reviews', { review_id: r.review_id, order_id: null, approved: r.approved, data: r }, 'review_id'); }
}
async function listReviews(approvedOnly) {
  if (!USE_SB) return mem.reviews.filter(r => !approvedOnly || r.approved);
  /* perf: 全表 jsonb 是论坛/资料/排行榜共同底座; 8s 缓存+并发合并, 本机写 saveReview 立即失效,
     跨实例最迟 8s 可见。approvedOnly 从同一缓存过滤, 不再单独查库。 */
  if (!reviewsCache.rows || Date.now() - reviewsCache.at >= 8000) {
    if (!reviewsInflight) reviewsInflight = (async () => {
      const rows = [];
      for (let off = 0; off < 10000; off += 1000) {
        const pageRows = await sbSelect('shop_reviews',
          'select=data&order=created_at.asc&limit=1000&offset=' + off);
        rows.push(...pageRows);
        if (pageRows.length < 1000) break;
      }
      reviewsCache = { at: Date.now(), rows: rows.map(r => r.data) };
      return reviewsCache.rows;
    })().finally(() => { reviewsInflight = null; });
    await reviewsInflight;
  }
  return approvedOnly ? reviewsCache.rows.filter(r => r.approved) : reviewsCache.rows;
}
function publicOrder(o, full) {
  const out = { order_id: o.order_id, status: o.status, status_label: LABELS[o.status] || o.status,
    subject: o.subject, service_type: o.service_type, tier: o.tier, delivery_format: o.delivery_format,
    deadline: o.deadline, createdAt: o.createdAt, updatedAt: o.updatedAt,
    quote_amount: o.quote_amount ?? null, pay_amount: o.pay_amount ?? null, tail: o.tail ?? null, free_week: Boolean(o.free_week),
    due_amount: (isFreeOrder(o) || (freeWeekActive() && ['quoted','pending_clarify'].includes(o.status))) ? 0
      : (o.status === 'quoted' ? (o.pay_amount ?? null) : 0),
    payable_amount: (isFreeOrder(o) || (freeWeekActive() && ['quoted','pending_clarify'].includes(o.status))) ? 0
      : (o.status === 'quoted' ? (o.pay_amount ?? null) : 0),
    pay_stage: o.pay_stage || null, pay_expires_at: o.pay_expires_at || null, pay_sig: o.pay_sig || null,
    pay_status: o.pay_status || (o.status==='quoted'?'unpaid':null), pay_status_label: PAY_LABELS[o.pay_status] || null,
    original_amount: o.original_amount || o.quote_amount || null, deposit_amount: o.deposit_amount || null, balance_amount: o.balance_amount || null, auto_quote: Boolean(o.auto_quote), paid_amount: o.paid_amount || null, version: o.version || 1,
    rush_level: o.rush_level || null, revision_quota: o.revision_quota ?? null, delivery_note: o.delivery_note || null, events: o.events || [] };
  if (full) { out.requirements = o.requirements; out.contact = o.contact; out.user_email = o.user_email;
    out.notes = o.notes; out.school = o.school; out.collision_note = o.collision_note || null; out.verification = o.verification || null; out.paid_channel = o.paid_channel || null; out.client_ip = o.client_ip || null; }
  return out;
}
function event(o, type, note) { (o.events = o.events || []).push({ type, note: clean(note, 300), at: now() }); }
function paySig(o) {
  if (!SIGN_SECRET) return null;
  return crypto.createHmac('sha256', SIGN_SECRET)
    .update([o.order_id, o.pay_amount, o.tail, o.pay_expires_at].join('|')).digest('hex').slice(0, 32);
}
function keyCipherKey(){return crypto.createHash('sha256').update(SIGN_SECRET||ADMIN||NOTIFY_SECRET||SB_KEY||'baoku-local').digest();}
function keyCipherKeyLegacy(){return crypto.createHash('sha256').update('baoku-local').digest();}
function encryptKey(key){const iv=crypto.randomBytes(12);const c=crypto.createCipheriv('aes-256-gcm',keyCipherKey(),iv);
  const enc=Buffer.concat([c.update(key,'utf8'),c.final()]);return [iv.toString('base64'),c.getAuthTag().toString('base64'),enc.toString('base64')].join('.');}
function decryptKey(v){const a=String(v||'').split('.');if(a.length!==3)return null;
  for(const k of [keyCipherKey(),keyCipherKeyLegacy()]){try{
  const d=crypto.createDecipheriv('aes-256-gcm',k,Buffer.from(a[0],'base64'));
  d.setAuthTag(Buffer.from(a[1],'base64'));return Buffer.concat([d.update(Buffer.from(a[2],'base64')),d.final()]).toString('utf8');}catch(e){}}
  return null;}
async function issueKey(o,amount,channel,notifyId){
  if(o.key_hash && o.key_stage===(o.pay_stage||'deposit')) return decryptKey(o.key_enc);
  const raw=crypto.randomBytes(8).toString('hex').toUpperCase();
  const key='KEY-'+raw.slice(0,4)+'-'+raw.slice(4,8)+'-'+raw.slice(8,12)+'-'+raw.slice(12,16);
  o.key_hash=sha(key);o.key_enc=encryptKey(key);o.key_used=false;o.key_stage=o.pay_stage||'deposit';
  o.pay_status='matched';o.slot_cooldown_until=new Date(Date.now()+SLOT_COOLDOWN_MS).toISOString();o.version=(o.version||1)+1;
  o.paid_channel=channel;o.paid_amount=amount;o.paid_at=now();
  if(notifyId)o.notify_id=notifyId;
  o.status=o.pay_stage==='balance'?'balance_paid':'deposit_paid';
  event(o,'paid',channel+' 到账 '+amount);await saveOrder(o);notify('order_paid',o);
  try{ if(o.invite_code && typeof earnEntry==='function'){
    const rows=await forumAllRows();
    const amb=rows.find(r=>r.type==='forum_verify'&&r.ambassador&&r.invite_code===o.invite_code&&r.status==='approved');
    if(amb && !(amb.earnings||[]).some(e=>e.order_id===o.order_id)){
      const pts=Math.round(amount*100*EARN_RULES.ambassador_order_rate);
      if(pts>0){earnEntry(amb,'ambassador_order',pts,'被邀同学下单到账'+amount+'元,大使8%折积分(交付确认后可用)','pending',o.order_id);
        await saveReview(amb);} } } }catch(e){}
  return key;}
const webhookQueue=[];
async function reconQueue(kind,detail){ const r={review_id:'RECON-'+Date.now().toString(36).toUpperCase()+crypto.randomBytes(3).toString('hex').toUpperCase(),type:'pay_recon',kind,status:'pending',detail,createdAt:now(),approved:false,order_id:detail&&detail.order_id||null}; try{await saveReview(r);}catch(e){} return r; }
async function closeExpiredOrders(all){ const t=Date.now(); let n=0; for(const o of all){ if(o.status==='quoted'&&o.pay_expires_at&&Date.parse(o.pay_expires_at)<=t){ o.status='pay_expired'; o.pay_status='expired_closed'; o.slot_cooldown_until=new Date(t+SLOT_COOLDOWN_MS).toISOString(); o.version=(o.version||1)+1; event(o,'pay_expired','付款超时自动关单,尾数进入10分钟冷却,7天内唯一精确迟付自动认单发密钥'); await saveOrder(o); n++; } } return n; }
function slotReserved(x,t){ if(!x.pay_amount) return false; if(x.status==='quoted'&&(!x.pay_expires_at||Date.parse(x.pay_expires_at)>t)) return true; return Boolean(x.slot_cooldown_until&&Date.parse(x.slot_cooldown_until)>t); }

/* free-week-all-v1: ZYX 2026-12-29 商城全部免费一星期至 2027-01-05T08:32:53+08:00 */
const FREE_WEEK_END = Date.parse(process.env.FREE_WEEK_END || '2027-01-05T08:32:53+08:00');
function freeWeekActive() { return Date.now() < FREE_WEEK_END; }
function isFreeOrder(o){ return Boolean(o && (o.free_week || o.pay_status==='free_week' || (Number(o.pay_amount)===0 && Number(o.quote_amount||0)===0 && Number(o.balance_amount||0)===0))); }
/* auto-quote-20261226: 建单即按起步价x档位自动报价, 定金50%带尾数出付款单, 不等人工 */
const SERVICE_PRICES = { '简历/求职材料':20,'简历制作':20,'翻译/英语':20,'翻译':20,
  '论文成稿修改与排版':25,'论文辅导与排版修改与排版':25,'论文成稿':25,'论文辅导与排版':25,'PPT/视频':30,'PPT制作':30,'PPT 制作':30,
  '平面设计':30,'CAD 制图':60,'CAD制图':60,'视频制作':60,'电路/PCB制作':80,
  '电路 / PCB 制作':80,'网站制作':100,'3D 建模':100,'3D建模':100,
  'Unity 制作':120,'Unity制作':120,'虚幻引擎 (UE) 制作':150,'UE 制作':150,'UE制作':150 };
function tierMult(tier){ const s=String(tier||'');
  if(/×\s*2(\.0)?/.test(s)||/x\s*2(\.0)?/i.test(s)) return 2;
  if(/×\s*1\.5/.test(s)||/x\s*1\.5/i.test(s)) return 1.5; return 1; }
function serviceBasePrice(o){
  const st=String((o&&o.service_type)||'').trim();
  if(SERVICE_PRICES[st]) return SERVICE_PRICES[st];
  const hay=(st+' '+String((o&&o.type)||'')+' '+String((o&&o.subject)||'')).toLowerCase();
  const kw=[[/论文|paper/,25],[/简历|求职|resume/,20],[/翻译|英语|translation/,20],
    [/ppt|演示/,30],[/平面|海报|设计/,30],[/cad|制图/,60],[/视频|剪辑/,60],
    [/电路|pcb/,80],[/网站|小程序|web/,100],[/3d|建模/,100],[/unity/,120],[/ue|虚幻|unreal/,150]];
  for(const [re,price] of kw) if(re.test(hay)) return price;
  return 25; /* 未知服务也立即出码待付款, 按最低档定金, 后续人工核对多退少补, 绝不卡待问清 */
}
async function autoQuoteOrder(o, allHint){
  if(!o || !['pending_clarify','quoted'].includes(o.status)) return false;
  if (o.status === 'quoted' && !freeWeekActive()) return false;
  const base = serviceBasePrice(o);
  if(!base) return false;
  if (freeWeekActive()) {
    o.quote_amount=0; o.original_amount=0; o.deposit_amount=0; o.balance_amount=0;
    o.tail=0; o.pay_amount=0; o.pay_stage='deposit'; o.pay_status='free_week';
    o.auto_quote=true; o.free_week=true; o.pay_expires_at=null; o.status='in_progress';
    o.pay_sig=paySig(o); o.version=(o.version||1)+1;
    event(o,'free_week','全部免费一星期: 本单免付,直接制作');
    await saveOrder(o); return true;
  }
  const total = Math.round(base*tierMult(o.tier)*100)/100;
  const deposit = Math.round(total*50)/100;
  const t = Date.now();
  const all = allHint || await listOrders(); await closeExpiredOrders(all);
  const used = new Set(all.filter(x=>x.order_id!==o.order_id && slotReserved(x,t))
    .map(x=>Math.round(x.pay_amount*100)));
  let tail=1; while(tail<=99 && used.has(Math.round(deposit*100)+tail)) tail++;
  if(tail>99) return false;
  o.quote_amount=total; o.original_amount=deposit; o.deposit_amount=deposit;
  o.balance_amount=Math.round((total-deposit)*100)/100;
  o.tail=tail; o.pay_amount=Math.round((deposit+tail/100)*100)/100;
  o.pay_stage='deposit'; o.pay_status='unpaid'; o.auto_quote=true;
  o.pay_expires_at=new Date(Date.now()+(Number(process.env.PAY_EXPIRE_MS)||600000)).toISOString();
  o.status='quoted'; o.pay_sig=paySig(o); o.version=(o.version||1)+1;
  event(o,'quoted','自动报价 '+total+'，先付定金应付 '+o.pay_amount+'，扫码备注订单号');
  await saveOrder(o); return true;
}
async function deliverWebhook(item){ if(!WEBHOOK) return; item.attempts=(item.attempts||0)+1; try{ const r=await fetch(WEBHOOK,{method:'POST',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json','X-Event-Id':item.event_id,'X-Delivery-Id':item.delivery_id,'X-Attempt':String(item.attempts)},body:JSON.stringify(item.payload)}); if(r.status>=200&&r.status<300){item.status='delivered';return;} if(r.status===410||(r.status>=400&&r.status<500&&![408,409,425,429].includes(r.status))){item.status='failed';item.last_error='http '+r.status;return;} throw new Error('http '+r.status); }catch(e){ item.last_error=e.message; item.status=item.attempts>=5?'failed':'pending'; if(item.status==='pending') setTimeout(()=>deliverWebhook(item),Math.min(60000,1000*Math.pow(2,item.attempts))).unref(); } }
function parseAmount(input){
  if(!input||typeof input!=='object')return null;
  if(input.amount!=null&&input.amount!==''){const a=Number(input.amount);
    return a>0&&a<=100000&&Math.abs(a*100-Math.round(a*100))<0.001?Math.round(a*100)/100:null;}
  const text=[input.title,input.text,input.content].filter(Boolean).join(' ')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g,'');
  const m=text.match(/(?:收款|到账|收入|收到)[^0-9¥￥]{0,12}(?:(?:¥|￥)\s*([0-9]+(?:\.[0-9]{1,2})?)\s*元?|([0-9]+(?:\.[0-9]{1,2})?)\s*元)/)||
          text.match(/(?:¥|￥)\s*([0-9]+(?:\.[0-9]{1,2})?)/)||
          text.match(/([0-9]+(?:\.[0-9]{1,2})?)\s*元/);
  if(!m)return null;const a=Math.round(Number(m[1]||m[2])*100)/100;
  return a>0&&a<=100000?a:null;}
async function canAccess(req, o, contact) {
  if (isAdmin(req)) return true;
  const email = await authUser(req);
  if (email && o.user_email === email) return true;
  return Boolean(contact) && safeEq(clean(contact, 200), o.contact);
}

/* ---- forum: 大论坛 + 学校版块 + 同网(局域)版块，用户挂学校名 ----
   存储复用 shop_reviews jsonb（type=forum_post/forum_reply），不新建表。
   局域判定：同一校园网出口 IP 网段（IPv4 /24、IPv6 前4组）哈希成 lan_key，
   只存哈希、永不回传 IP 本身。同校同网用户自动落同一局域版块。 */
function clientIp(req) {
  // Behind Railway's proxy the LAST XFF entry is the address the proxy saw;
  // earlier entries are client-supplied and spoofable. Validate shape too.
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  const cand = (xff.length ? xff[xff.length - 1] : (req.socket.remoteAddress || '')).replace(/^::ffff:/, '');
  return net.isIP(cand) ? cand : 'invalid-ip';
}
function isPrivateIp(ip) {
  const v = String(ip || '').toLowerCase();
  if (net.isIPv4(v)) { const p = v.split('.').map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 192 && p[1] === 168) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 169 && p[1] === 254) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224; }
  return v === '::1' || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') ||
    v.startsWith('feb') || v.startsWith('fc') || v.startsWith('fd') || v === '::';
}
function lanKey(req) {
  const ip = clientIp(req);
  let net = ip;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) net = ip.split('.').slice(0, 3).join('.') + '.0/24';
  else if (ip.includes(':')) net = ip.split(':').slice(0, 4).join(':') + '::/64';
  return sha('lan|' + net).slice(0, 16);
}
const FORUM_BANNED = ['刷单', '赌博', '博彩', '裸聊', '代考', '替考', '出售答案', '卖答案'];
function forumBad(text) { return FORUM_BANNED.some(w => text.includes(w)) || (text.match(/https?:\/\//g) || []).length > 2; }
const FORUM_STICKERS = { laugh:'😂', cry:'😭', love:'😍', cool:'😎', think:'🤔', ok:'👌',
  good:'👍', clap:'👏', fire:'🔥', heart:'❤️', doge:'🐶', cat:'🐱', party:'🎉', study:'📚',
  coffee:'☕', sleep:'😴', wow:'😮', angry:'😡', shy:'🥺', salute:'🫡' };
function forumPublic(r, replyCount, slim) {
  return { post_id: r.post_id || r.review_id, review_id: r.review_id, scope: r.scope, title: r.title || '', text: r.text || '',
    nickname: r.anonymous ? '匿名同学' : r.nickname, school: r.school, category: r.category || '交流', anonymous: Boolean(r.anonymous),
    author_id: r.anonymous ? null : (r.author_id || null), author_avatar: r.anonymous ? null : (r.author_avatar || null), verified: Boolean(r.verified),
    identity_type: r.identity_type || 'student_undergrad',
    badge: r.anonymous ? '匿名' : (r.badge || null), ad: Boolean(r.ad),
    sticker: r.sticker && FORUM_STICKERS[r.sticker] ? r.sticker : null,
    sticker_img: slim ? null : (r.sticker_img || null), has_sticker_img: Boolean(r.sticker_img),
    voice_data: slim ? null : (r.voice_data || null), has_voice: Boolean(r.voice_data), voice_dur: r.voice_dur || null,
    best_reply_id: r.best_reply_id || null,
    poll: r.poll ? { options: r.poll.options.map(o => ({ text: o.text, votes: (o.voters || []).length })),
      total: r.poll.options.reduce((n, o) => n + (o.voters || []).length, 0) } : null,
    views: r.views || 0, likes: (r.liked_by || []).length,
    pinned: Boolean(r.pinned), essence: Boolean(r.essence), tags: r.tags || [], post_status: r.post_status || 'open', price: r.price || null,
    heat: forumHeat(r, replyCount), hot: forumHeat(r, replyCount) >= 20,
    reply_count: replyCount || 0, seed: Boolean(r.seed), createdAt: r.createdAt };
}
function forumHeat(r, replyCount) {
  const ageH = Math.max(1, (Date.now() - Date.parse(r.createdAt || '')) / 3600000 || 1);
  const raw = (replyCount || 0) * 4 + (r.liked_by || []).length * 3 + (r.views || 0) * 0.2 + (r.essence ? 15 : 0);
  return Math.round(raw / Math.pow(ageH + 2, 0.6) * 10) / 10;
}
const FORUM_LEVELS = [
  [0,1,'新吧友','认证挂校名,发帖回复建群私聊'],
  [20,2,'活跃吧友','解锁投票帖与资料分享'],
  [60,3,'资深吧友','校内版块优先展示'],
  [150,4,'吧内达人','达人标识,回复更易被采纳'],
  [400,5,'传奇吧友','传奇标识,资料库推荐位'],
  [650,6,'校园明星','明星标识,学校榜高亮'],
  [1000,7,'资料大神','大神标识,资料优先审核'],
  [1500,8,'论坛元老','元老标识,活动优先参与'],
  [2200,9,'宝库之星','之星标识,专属勋章墙'],
  [3200,10,'宝库守护者','守护者标识,最高荣誉'],
];
const FORUM_EARN = [
  ['每日签到',2],['发帖',5],['回复',2],['被点赞',3],['帖子精华',20],
  ['回复被采纳最佳',15],['分享资料',10],['资料被下载(每次,上限50)',2],
  ['学完一课',3],['邀请同学(同校翻倍)',20],
];
function forumLevel(rows, authorId) {
  const bd = { checkin:0, learn:0, invite:0, posts:0, replies:0, resources:0, likes:0, essence:0, best:0 };
  if (!authorId) return { points:0, level:1, title:FORUM_LEVELS[0][2], privileges:FORUM_LEVELS[0][3],
    progress:0, next:{ level:2, title:FORUM_LEVELS[1][2], need:FORUM_LEVELS[1][0], points_to_next:FORUM_LEVELS[1][0] }, breakdown:bd };
  const bestIds = new Set(rows.filter(p => p.type === 'forum_post' && p.best_reply_id && p.author_id !== authorId).map(p => p.best_reply_id));
  const postAuthor = {}; rows.forEach(p => { if (p.type === 'forum_post') postAuthor[p.post_id] = p.author_id; });
  for (const r of rows) {
    if (r.type === 'forum_verify' && r.verify_id === authorId) {
      bd.checkin += (r.checkins || []).length * 2;
      bd.learn += (r.learn_done || []).length * 3;
      bd.invite += (r.invite_bonus || 0);
    }
    if (r.author_id !== authorId) continue;
    if (r.type === 'forum_post') bd.posts += 5;
    if (r.type === 'forum_reply' && postAuthor[r.post_id] !== authorId) bd.replies += 2;
    if (r.type === 'forum_resource' && r.approved) bd.resources += 10 + Math.min(50, (r.downloads || 0) * 2);
    bd.likes += (r.liked_by || []).filter(x => x !== authorId).length * 3;
    if (r.essence) bd.essence += 20;
    if (r.type === 'forum_reply' && bestIds.has(r.review_id)) bd.best += 15;
  }
  const points = Object.values(bd).reduce((a, b) => a + b, 0);
  let idx = 0;
  for (let i = 0; i < FORUM_LEVELS.length; i++) if (points >= FORUM_LEVELS[i][0]) idx = i;
  const cur = FORUM_LEVELS[idx], nxt = FORUM_LEVELS[idx + 1] || null;
  const progress = nxt ? Math.min(100, Math.round((points - cur[0]) / (nxt[0] - cur[0]) * 100)) : 100;
  return { points, level: cur[1], title: cur[2], privileges: cur[3], progress,
    next: nxt ? { level: nxt[1], title: nxt[2], need: nxt[0], points_to_next: Math.max(0, nxt[0] - points) } : null,
    breakdown: bd };
}


/* ---- 排行榜: 用户榜 + 资料下载榜 (防刷: 按日封顶/分类封顶/去重下载/官方访客不入榜) ---- */
function lbDay(t){ const d=Date.parse(t||''); return isNaN(d)?'':new Date(d+8*3600000).toISOString().slice(0,10); }
function lbDailyCounted(items, perDay){ const by={}; for(const r of items){ const d=lbDay(r.createdAt)||'x'; by[d]=(by[d]||0)+1; }
  return Object.values(by).reduce((n,c)=>n+Math.min(c,perDay),0); }
async function registeredUserCount() {
  let n = 0;
  try { n = Math.max(n, (await adminUsers()).length); } catch (e) {}
  try {
    const emails = new Set();
    (await listReviews(false)).forEach(r => { if (r.type === 'auth_ip' && r.email) emails.add(r.email); });
    n = Math.max(n, emails.size);
  } catch (e) {}
  try {
    const emails = new Set();
    (await listOrders()).forEach(o => { if (o.user_email) emails.add(o.user_email); });
    n = Math.max(n, emails.size);
  } catch (e) {}
  return n;
}
const visitIpCache = new Map(); // day|ip -> row (persist throttled, first hit always persisted)
async function recordVisitIp(req, page, from) {
  const ip = clientIp(req), day = now().slice(0, 10), key = day + '|' + ip;
  let row = visitIpCache.get(key);
  if (!row) {
    const rid = 'visitip-' + sha(key).slice(0, 32);
    if (!USE_SB) row = mem.reviews.find(r => r.review_id === rid) || null;
    else {
      try {
        const found = await sbSelect('shop_reviews', 'review_id=eq.' + rid + '&select=data&limit=1');
        row = found[0] && found[0].data || null;
      } catch (e) { row = null; }
    }
    if (!row) row = { review_id: rid, order_id: rid, approved: false, type: 'visit_ip',
      ip, day, pages: {}, froms: {}, count: 0, first_at: now(), createdAt: now() };
    visitIpCache.set(key, row);
    if (visitIpCache.size > 20000) visitIpCache.delete(visitIpCache.keys().next().value);
  }
  const newPage = !row.pages[page];
  row.pages[page] = (row.pages[page] || 0) + 1;
  row.froms[from] = (row.froms[from] || 0) + 1;
  row.count = (row.count || 0) + 1;
  row.last_at = now(); row.last_page = page;
  row.ua = clean(req.headers['user-agent'], 200) || row.ua || null;
  row.referer = clean(req.headers.referer || req.headers.referrer, 200) || row.referer || null;
  if (req.headers.authorization) {
    try { const email = await authUser(req); if (email) row.email = email; } catch (e) {}
  }
  const t = Date.now();
  if (newPage || !row._persisted_at || t - row._persisted_at >= 60000) {
    row._persisted_at = t;
    const { _persisted_at, ...persisted } = row;
    try { await saveReview(persisted); } catch (e) { console.error('recordVisitIp', e.message); }
  }
  return row;
}
function leaderboardData(rows, meId){
  const postAuthor={}; rows.forEach(p=>{ if(p.type==='forum_post') postAuthor[p.post_id]=p.author_id; });
  const users=rows.filter(r=>r.type==='forum_verify'&&r.status==='approved'
    && identityOf(r)!=='official' && identityOf(r)!=='visitor'
    && r.nickname && r.nickname!=='宝库官方' && r.school);
  const byAuthor=new Map();
  for(const r of rows){ if(!r.author_id) continue; const a=byAuthor.get(r.author_id); if(a)a.push(r); else byAuthor.set(r.author_id,[r]); }
  const ranked=users.map(u=>{
    const mine=byAuthor.get(u.verify_id)||[];
    const posts=mine.filter(r=>r.type==='forum_post'&&r.approved&&!r.anonymous&&r.scope!=='lan');
    const replies=mine.filter(r=>r.type==='forum_reply'&&r.approved&&postAuthor[r.post_id]!==u.verify_id);
    const resources=mine.filter(r=>r.type==='forum_resource'&&r.approved);
    const lv=forumLevel(rows,u.verify_id), bd=lv.breakdown||{};
    const resScore=Math.min(200, resources.reduce((n,r)=>n+10+Math.min(50,new Set(r.downloaded_by||[]).size*2),0));
    const score=Math.min(bd.checkin||0,60)+Math.min(bd.learn||0,36)+Math.min(bd.invite||0,200)
      +Math.min(lbDailyCounted(posts,3)*5,150)+Math.min(lbDailyCounted(replies,10)*2,120)
      +resScore+Math.min(bd.likes||0,90)+Math.min(bd.essence||0,60)+Math.min(bd.best||0,75);
    return { nickname:u.nickname, school:u.school, badge:identityBadge(u),
      points:lv.points, level:lv.level, level_title:lv.title,
      posts:posts.length, replies:replies.length, resources:resources.length,
      score, _id:u.verify_id, _at:u.createdAt||'' };
  }).sort((a,b)=>b.score-a.score||b.points-a.points||b.posts-a.posts||String(a._at).localeCompare(String(b._at)));
  const meIdx=meId?ranked.findIndex(x=>x._id===meId):-1;
  const userTop=ranked.slice(0,20).map((x,i)=>{ const {_id,_at,...pub}=x; return Object.assign({rank:i+1},pub); });
  const stats={}; rows.filter(r=>r.type==='forum_resource_stat').forEach(r=>{ stats[r.resource_id]=new Set(r.downloaded_by||[]); });
  const allRes=RESOURCE_SEED.concat(rows.filter(r=>r.type==='forum_resource'&&r.approved));
  const dlAll=allRes.map(r=>{
    const uniq=new Set([...(r.downloaded_by||[]),...((stats[r.resource_id]||new Set()))]);
    if(r.author_id) uniq.delete(r.author_id);
    const dl=uniq.size;
    return { resource_id:r.resource_id, title:r.title, cat:r.cat, subject:r.subject||'',
      nickname:r.nickname, school:r.school, downloads:dl, unique_downloads:uniq.size,
      likes:(r.liked_by||[]).filter(x=>x!==r.author_id).length, cost:r.cost||0, seed:Boolean(r.seed) };
  });
  const byDl=(a,b)=>b.downloads-a.downloads||b.likes-a.likes||String(a.title).localeCompare(String(b.title));
  const downloads=dlAll.filter(x=>x.downloads>0).sort(byDl).slice(0,20).map((x,i)=>Object.assign({rank:i+1},x));
  const official_downloads=dlAll.filter(x=>x.seed&&x.downloads>0).sort(byDl).slice(0,20).map((x,i)=>Object.assign({rank:i+1},x));
  const verified_users=rows.filter(r=>r.type==='forum_verify'&&r.status==='approved'
    && identityOf(r)!=='official' && identityOf(r)!=='visitor').length;
  const total_downloads=dlAll.reduce((n,x)=>n+x.downloads,0);
  return { users:userTop, downloads, official_downloads,
    me: meIdx>=0?{rank:meIdx+1,total:ranked.length,score:ranked[meIdx].score,points:ranked[meIdx].points}:null,
    total_users:ranked.length, verified_users,
    total_resources:allRes.length, official_resources:RESOURCE_SEED.length,
    user_resources:allRes.length-RESOURCE_SEED.length, total_downloads,
    basis:'real-dedup-downloads-only',
    users_empty_hint: ranked.length?null:('暂无同学入榜。当前真实已认证 '+verified_users+' 人,完成学校认证、发帖或分享资料后会出现在这里,不造假排名。'),
    downloads_empty_hint: downloads.length?null:('暂无真实下载记录。官方资料 '+RESOURCE_SEED.length+' 份、资料共 '+allRes.length+' 份,有人真实下载后按去重人数上榜,0下载不排名。'),
    rule:'真实口径:用户榜只含真实已认证同学,按防刷分排(发帖每天最多计3帖、回复每天最多计10条,各项封顶),官方与访客不入榜;资料榜只按真实去重下载人数排,自己下载不算,0下载不入榜,不造假用户与下载。' };
}

/* ---- 资料库/学习库/勋章/积分折扣: 粘性 ---- */
const LEARN_SEED = [
  {id:'learn-resume',cat:'求职',title:'简历成品长什么样',desc:'看一份能直接投的简历结构,照着改自己的。',url:'/samples',minutes:5},
  {id:'learn-ppt',cat:'汇报',title:'PPT 一页一结论',desc:'标题写结论,正文只留证据,汇报不被打回。',url:'/samples',minutes:5},
  {id:'learn-paper',cat:'论文',title:'论文提纲先行',desc:'先定问题、方法、结论三句,再展开写。',url:'/service-paper',minutes:8},
  {id:'learn-excel',cat:'办公',title:'Excel 台账不乱',desc:'一表一事、公式锁定、筛选汇总。',url:'/samples',minutes:6},
  {id:'learn-cad',cat:'工科',title:'CAD 图纸看什么',desc:'尺寸、公差、粗糙度三处先核。',url:'/service-cad',minutes:6},
  {id:'learn-pcb',cat:'工科',title:'PCB 从原理图到打样',desc:'原理图、布局、DRC、Gerber 一条线。',url:'/service-circuit',minutes:8},
  {id:'learn-video',cat:'创作',title:'短视频前2秒钩子',desc:'先给结果画面,再讲过程。',url:'/service-video',minutes:5},
  {id:'learn-site',cat:'开发',title:'做网站先定三页',desc:'首页、详情、下单,先跑通再美化。',url:'/service-website',minutes:6},
  {id:'learn-unity',cat:'开发',title:'Unity 状态机入门',desc:'待机、移动、攻击三状态先拆清。',url:'/service-unity',minutes:8},
  {id:'learn-translate',cat:'语言',title:'翻译术语表先行',desc:'专名统一,全文不打架。',url:'/service-translation',minutes:5},
  {id:'learn-checkin',cat:'习惯',title:'每日签到攒积分',desc:'签到+2分,100分抵1元下单折扣。',url:'/forum',minutes:1},
  {id:'learn-ask',cat:'互助',title:'在论坛问个好问题',desc:'说清学校、科目、卡在哪一步,回复快一倍。',url:'/forum',minutes:3},
];
/* RESOURCE_FILES_116 */
const RESOURCE_FILES={"accounting-basics.md": "# 会计基础入门框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 核心等式\n资产等于负债加所有者权益;利润等于收入减费用。所有分录都回到这两条等式检验。\n## 借贷记账\n资产费用借增贷减,负债权益收入贷增借减;每笔业务先判涉及科目与增减,再写分录,借贷金额必相等。\n## 科目地图\n资产类(现金/应收/存货/固定资产)、负债类(应付/借款)、权益类(实收资本/留存收益)、损益类(收入/成本/费用)。\n## 三张报表\n资产负债表看家底,利润表看赚亏,现金流量表看钱进出;三表勾稽关系是面试与考试高频。\n## 练习\n用虚拟小店一个月流水自己记账出报表,错一处全表对不平,正好练检查。\n", "ai-study-compliant.md": "# 大学生AI学习工具合规使用指南\n宝库原创整理,2026-12-28。各校与各课程规定不同,先查本校教务与任课教师要求,本指南不替代校规。\n## 能用的场景\n概念讲解:让工具换三种说法讲清一个概念,再自己合上屏幕复述。错题分析:贴自己的解题过程请它指出第一步错在哪,不直接要答案。提纲与自测:生成复习提纲与自测题,答案自己先写再对照。语言润色:改自己已写好的句子,保留原意并逐句核对。代码调试:贴报错与最小复现,请它解释原因,改完自己跑通并能讲清。\n## 核查流程\nAI给的公式、年份、法条、文献一律回教材、官方站或数据库核对,查不到的删掉不用。引用只引自己真读过的原文,页码与出处自己核。提交前自问:这份作业每一部分我能否当面讲清,讲不清的部分重做。\n## 披露写法\n课程要求披露时写清工具名称、使用环节与自己完成的部分,例如:本文提纲阶段使用AI工具辅助梳理,论证与文字由本人完成,引用已逐条核对。保留提问记录备查,不删改。\n## 来源\n", "baoyan-guide.md": "# 保研指南:时间线与材料清单\n宝库原创整理,2026-12-26。政策以本校与目标院校当年通知为准。\n## 时间线\n大一二:绩点与英语打底,进实验室/竞赛。大三上:定方向与目标院校梯队。大三下至暑假:夏令营报名与参营。9月:预推免与系统填报确认。\n## 材料清单\n成绩单/排名证明/英语成绩/获奖证书/科研证明/个人陈述/推荐信/身份证学生证扫描件,按学校建文件夹命名。\n## 选校梯队\n冲/稳/保各2-3所,看导师方向匹配与往年录取背景,不只看学校名气。\n## 避坑\n不造假材料;确认本校推免资格规则;系统填报时间节点设闹钟。\n", "business-plan.md": "# 创业计划书框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。示例项目为虚拟校园服务,财务数字为演示测算,比赛与融资以真实调研为准。\n## 六章骨架\n一项目概述:一句话说清为谁解决什么问题。二产品与服务:功能、交付方式、与现有替代方案的区别。三市场分析:目标人群规模估算方法、竞品对比表。四运营计划:获客渠道、团队分工、里程碑时间表。五财务测算:收入假设、成本清单、盈亏平衡点,假设逐条标注。六风险与对策:需求不成立、成本超支、合规三类各给预案。\n## 评审关注\n数据来源可查、假设不夸张、团队能执行、钱花在哪说得清。\n## 附件\n调研问卷样本、原型图、合作意向等证据材料目录。\n", "c-language.md": "# C语言入门与期末复习路线\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 四周路线\n第1周:变量、运算符、分支循环,每天手写10个小题并上机验证。第2周:数组与字符串、函数与递归。第3周:指针与地址、指针与数组/函数的关系。第4周:结构体、文件读写、综合小程序。\n## 期末高频\n循环嵌套输出图形、冒泡与选择排序、字符串处理函数自实现、指针传参交换两数、结构体数组排序、文件打开模式与读写函数配对。\n## 调试规矩\n报错先看第一条;用打印中间变量定位;数组越界与未初始化是最常见隐形错误;每改一处只改一个变量再运行。\n## 自测\n合上书能默写排序与字符串拷贝,能讲清指针变量存的是地址,就算过关。\n", "cad-annotation.md": "# CAD标注速查\n宝库原创整理,2026-12-26。按GB/T机械制图通用口径,具体以课程/企业标准为准。\n## 尺寸\n定形尺寸定大小,定位尺寸定位置;重要尺寸直接标注不靠链式累加;同一尺寸只标一次。\n## 配合与公差\n孔轴配合看代号:H7/g6间隙、H7/k6过渡、H7/p6过盈(示例口径);未注公差按图样技术要求等级。\n## 形位公差\n形状:直线度/平面度/圆度/圆柱度;位置:平行/垂直/同轴/对称;标注框格:符号-公差值-基准。\n## 表面粗糙度\nRa数值越小越光;加工面与非加工面符号分开;标注在轮廓线或引出线上。\n## 出图自查\n比例/图幅/标题栏/材料/数量/视图够不够表达/剖视位置/尺寸闭环。\n", "cet-after-exam.md": "# 四六级考后规划与查分清单\n宝库原创整理,2026-12-27。报名、查分与成绩以中国教育考试网为准。\n## 查分先记节点\n2026年12月笔试成绩预计2027年2月中下旬发布(以官方通知为准)。查分备好姓名与证件信息,入口 cet.neea.edu.cn,出分当天错峰查。\n## 按估分分流\n四级边缘:守住高频词与长难句,每周2篇精读不断线。四级稳过:转六级学术词汇与长篇阅读定位。已过六级:按保研、免修或求职目标决定是否刷分,门槛逐校查官网,不听口传分数。\n## 期末优先\n12月下旬到1月先守专业课绩点,英语寒假每天20-30分钟轻量输入即可,不与期末抢时间。\n## 口语单列\n需要口语证明的,关注下一考季CET-SET报名窗口,与笔试报名一并规划,成绩等级以官方规则为准。\n## 来源\n中国教育考试网四六级 https://cet.neea.edu.cn/ 核验2026-12-27。\n", "cet-translation.md": "# 四六级翻译句型框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n主干先行定语后置文化词处理原创框架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "cet-vocab.md": "# 四六级高频词表框架与背法\n宝库原创整理,2026-12-26。词汇范围以官方考试大纲词表为准。\n## 分组\n教育/科技/环境/健康/经济/文化/社会七个主题组,每组先背核心词再背搭配。\n## 背法\n一天一组:读例句→遮中文自测→错词进错词表→第2/4/7天复习。只背中文意思不够,要背搭配:make a decision、take measures、play a role。\n## 题型联动\n听力:先看选项划关键词。阅读:定位句找同义替换。翻译:先搭主谓宾再补修饰。写作:观点-理由-例子-结论四段。\n## 自测表\n日期/组别/新词数/错词数/复习完成打勾。连续7天不断线比一天背300个管用。\n", "cet6-reading.md": "# 六级阅读题型打法\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n仔细阅读匹配选词填空时间分配原创方法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "circuit-analysis.md": "# 电路分析考点提纲\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 基础\nKCL/KVL与参考方向、电阻串并联与星三角变换、电源等效变换、支路电流法与节点电压法选型(节点少用节点法)。\n## 定理\n叠加定理(独立源单独作用,受控源保留)、戴维南与诺顿等效(求开路电压与等效电阻)、最大功率传输条件。\n## 动态与正弦稳态\n一阶电路三要素法(初值/稳态值/时间常数)、相量法、阻抗与导纳、功率因数与无功补偿、谐振条件与品质因数。\n## 三相电路\n星形/三角形接法线相量关系、对称三相功率计算、中线作用。\n## 易错\n参考方向与实际方向混淆、受控源在等效电阻计算中误短路、相量角度象限。\n", "civil-service-exam.md": "# 考公行测备考框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。招考政策、科目与时间以当年官方公告为准,本文只给方法框架。\n## 模块打法\n言语:抓主旨句与逻辑词,选项对比择优。判断:图形推理记规律清单,逻辑判断分清必然与可能。数量:保易弃难,方程与比例题优先。资料分析:先看问题再找数,速算练估算与截位。常识:靠日常积累,不临考突击。\n## 时间分配\n按自己正确率排做题顺序,每模块设上限时间,到点跳题,涂卡留足时间并分段涂。\n## 复盘\n错题按模块与错因归类,同类连错三道就回炉该知识点;每周一次整卷模拟看总分与用时曲线。\n", "college-physics.md": "# 大学物理考点提纲:力学与电磁学\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 力学\n运动学两类问题(求导/积分)、牛顿定律与受力图、动量与角动量守恒条件、动能定理与机械能守恒、刚体转动惯量与转动定律。\n## 振动与波动\n简谐振动方程与旋转矢量、波函数读振幅波长波速、干涉与驻波条件、多普勒效应符号判断。\n## 电磁学\n电场强度与电势的叠加和高斯定理、静电场环路定理、电容与电场能量、毕奥-萨伐尔与安培环路、电磁感应与楞次定律、位移电流概念。\n## 解题顺序\n先画图定坐标与正方向,再列守恒/定理方程,最后代数;结果查量纲与极限情形,方向单独写清。\n", "computer-408-final.md": "# 计算机专业课期末地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n数据结构操作系统计网数据库期末考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "computer-network.md": "# 计算机网络考点提纲\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 分层与物理层\n五层模型每层职责与典型协议、编码与调制概念、信道复用。\n## 数据链路层\n差错检测、滑动窗口与确认重传、CSMA/CD思想、交换机转发与VLAN概念。\n## 网络层\nIPv4地址与子网划分计算(网络号/主机数/可用范围)、路由表最长前缀匹配、ARP与ICMP作用、IPv6要点。\n## 传输层\nTCP三次握手四次挥手状态、可靠传输与流量/拥塞控制、UDP适用场景、端口与套接字。\n## 应用层\nDNS解析过程、HTTP请求响应与状态码、FTP/邮件协议分工。\n## 计算题\n子网划分先算借位位数再写范围,握手题画时序图。\n", "contest-guide.md": "# 学科竞赛备赛清单\n宝库原创整理,2026-12-26。\n## 节奏\n赛前:组队分工(建模/编程/写作或硬件/软件/文档)、刷往年题、备模板与工具链。赛中:先定方案再动手,每天同步进度与风险。赛后:复盘与材料归档。\n## 分工表\n成员/负责模块/交付物/截止时间,写在共享文档。\n## 避坑\n不临阵换题、不堆未验证方案、论文/报告留足排版时间、提交前按规则逐项核对格式与命名。\n", "course-selection.md": "# 选课指南\n宝库原创整理,2026-12-26。各校规则不同,以教务系统与培养方案为准。\n## 优先级\n1 必修与先修链:卡毕业的先选。2 学分缺口:对照培养方案算。3 时间表:避免早八连排与考试周撞车。4 兴趣与技能课:一学期至多一门重课外。\n## 核实信息\n老师口碑看本校论坛/表白墙多源交叉,不信单条;考核方式(论文/考试/平时分占比)开学第一周确认。\n## 退改选\n记清退改选截止日;候补排位靠前才有希望;退课前确认学分与先修影响。\n", "data-analysis.md": "# 数据分析入门:表格到图表\n宝库原创整理,2026-12-26。\n## 四步\n1 清洗:去重、统一格式、缺失标注。2 透视:按维度汇总看结构。3 图表:趋势用折线、对比用柱状、占比用条形,标题写结论。4 结论:一句话发现+证据数字+建议动作。\n## 检查\n口径写清(时间范围/样本量)、异常值说明、图表不误导(坐标轴从0或标注)。\n## 练习\n用自己的消费/学习记录做一张周报图,坚持四周。\n", "data-structure.md": "# 数据结构考点提纲\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 线性结构\n顺序表与链表增删查复杂度、栈与队列应用(括号匹配/层次遍历)、串的模式匹配思想。\n## 树与二叉树\n遍历序列互推、二叉排序树查找与删除、平衡二叉树旋转类型、哈夫曼树与编码、堆的插入删除。\n## 图\n邻接矩阵与邻接表、DFS与BFS顺序、最小生成树(普里姆/克鲁斯卡尔)、最短路径(迪杰斯特拉)、拓扑排序与关键路径。\n## 查找与排序\n折半查找条件、二叉排序树与哈希冲突处理;插入/冒泡/选择/快速/归并/堆排序的复杂度与稳定性速记表自己默写一遍。\n## 答题\n", "dorm-life.md": "# 宿舍生活与校园办事清单\n宝库原创整理,2026-12-26。各校入口不同,按本校后勤/学工通知核对。\n## 清单\n校园卡充值与挂失、医保参保与报销、宿舍维修报修、快递驿站、图书馆借阅与座位预约、体育场馆预约、证明打印(在读/成绩单)。\n## 宿舍规矩\n作息与卫生轮值表贴门后;大功率电器按学校规定;贵重物品上锁;矛盾先沟通后找辅导员。\n## 安全\n", "english-grammar.md": "# 大学英语语法速查框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n时态语态从句非谓语速查原创整理。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "english-listening.md": "# 英语听力训练法\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 精听四步(每天20分钟)\n第一遍盲听抓大意;第二遍逐句听写,听不清处留空;第三遍对原文标出错因(连读/弱读/生词/反应慢);第四遍跟读原文模仿语音语调。\n## 泛听(每天10分钟)\n选能听懂七成的材料倍速适中,走路吃饭时听,不查词,只抓主题与态度。\n## 题型技巧\n长对话先看选项预判场景;短文听首句定主题;新闻听导语五要素;选项同义替换优先于原词复现。\n## 记录表\n日期/材料/正确率/主要错因/明日补什么。错因重复出现就专项练那一类发音现象。\n", "english-speaking.md": "# 英语口语练习计划:30天\n宝库原创整理,2026-12-26。\n## 每天20分钟\n5分钟跟读(影子跟读短音频)、5分钟复述(看图或短文)、10分钟主题独白录音回听。\n## 主题轮换\n校园/家乡/专业/爱好/旅行/科技/环境,一周一轮,每轮词汇升级。\n## 检查\n录音对比第一天与第三十天;错音单词进清单;流利度优先于完美语法。\n## 场景\n四六级口试、面试英文自我介绍各备一版1分钟稿并背熟结构不背死稿。\n", "english-writing.md": "# 英语写作框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。句式为原创框架示例,按题目替换内容,不背来源不明的范文全文。\n## 观点类四段\n开头:现象或观点一句。主体一:理由加例子。主体二:理由加对比或数据。结尾:重申观点加建议。\n## 图表类\n先描述趋势(上升/下降/占比)再分析原因最后预测或建议;数字只挑最显著的两三个,不逐个罗列。\n## 书信类\n称呼、正文三段(目的/细节/期待回复)、落款;语气按收信人身份调整。\n## 自查表\n时态统一、主谓一致、冠词与单复数、连接词不过量、每段首句是主题句、字数达标留两行余量。写完朗读一遍找别扭处。\n", "exam-accounting-2027-jan.md": "# 2027初级高级会计1月报名与信息采集地图\n宝库原创整理加官方公开信息索引,2027-01-02。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年度全国会计专业技术资格考试初级、高级报名时间为2027年1月5日9时至1月27日12时,缴费统一到1月27日18时截止,两个截止点差6小时,拖到最后一天要分开记。报名统一登录全国会计人员统一服务管理平台 ausm.mof.gov.cn。信息采集是最大分叉:湖北要求初、高级报考人员都先完成信息采集或变更、属地财政部门审核通过后才能报名,建议1月26日12时前完成;广东要求1月23日12时前完成信息采集,实行信息采集、网上报名、自动审核、网上缴费与考前审核;江西则明确初级无需信息采集直接报名上传佐证材料,高级须1月26日12时前完成信息采集或变更并审核通过。结论:不要拿外省口径套自己,先看报考地财政厅公告的信息采集条款,采集审核要留财政部门处理时间,别等1月26日才提交。考试:初级2027年5月15日至17日,高级5月15日,无纸化;准考证打印起止由各地在4月15日前公布;成绩预计初级6月25日、高级7月2日在全国平台公布。中级不在本轮:报名6月11日至7月2日、信息采集6月10日12时前完成,想考中级的现在先把采集信息更新到最新状态。属地变动的先按属地原则调转会计人员属地关系再报名。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先查报考地财政厅信息采集条款与截止日;只走 ausm.mof.gov.cn 官方平台;报名截止1月27日12时、缴费截止同日18时分开记;采集审核留提前量;准考证4月15日前看本地区公布。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n全国会计专业技术资格考试领导小组办公室《关于2027年度全国会计专业技术资格考试考务日程安排及有关事项的通知》会考〔2026〕2号;江西省财政厅2027年度会计资格考试江西考区公告;湖北省会计考办2026年12月25日通知;广东省财政厅2027年度会计资格考试考务日程通知。核验日期2027-01-02,政策变化以官方最新发布为准。\n", "exam-accounting-junior.md": "# 初级会计备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n实务经济法考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-bank-recruit.md": "# 银行秋招春招备考地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n## 来源\n各银行官方招聘网站、银保监与人社部公开信息。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-calendar-official.md": "# 全国考试官方日历索引\n来源:研招网中国教育考试网国家公务员局公开公告索引,日期每年以官方公告为准。提前设提醒核报名缴费准考证。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "exam-cet-2027-spring.md": "# 2027上半年四六级报名与资格核查表\n宝库原创整理加官方公开信息索引,2027-01-01。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年上半年全国大学英语四、六级考试官方日期截至2027年1月1日尚未公布,以下为往年节奏推算,不是官方承诺:报名多在3月(2024年、2025年报名公告均在3月上旬发布,各校3月中下旬陆续开放,窗口通常较短),笔试多在6月中旬周六(2024年6月15日、2025年6月14日),口试多在5月中下旬,上半年成绩多在8月公布。真正决定能否报上的是本校教务处开放的报名时段与考位,不是全国公告日,寒假先确认本校通知渠道。资格先核:报考六级须四级成绩425分及以上并修完相应课程,以中国教育考试网常见问题与本校规定为准;部分学校先校内资格审核或预报名,再进全国报名系统 cet-bm.neea.edu.cn,不要向代报名渠道提供个人信息。报名后核对姓名证件照片与科目,缴费成功保留凭证;口试准考证考前数日、笔试准考证考前一周左右开放,以当次通知为准,信息有误尽早联系学校或考点。寒假备考按听力、阅读、写译三块排,真题只用官方出版渠道,不买所谓内部答案与保过服务,考试作弊按校规与考试纪律处理。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n官方日期未公布不把推算当定论;盯本校教务报名时段与考位;六级先核四级425分资格;只走 cet-bm.neea.edu.cn 不代报;准考证开放后核对信息。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n中国教育考试网 https://cet.neea.edu.cn 历年考试安排与常见问题(2024、2025年上半年节点);2027年具体日期以教育部教育考试院与本校教务处当年通知为准。核验日期2027-01-01,政策变化以官方最新发布为准。\n", "exam-civil-police.md": "# 公安招警联考备考地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n公安机关招录分公务员招警与公安院校联考两条线，笔试在行测申论外加公安专业科目，另有体能测评与严格体检政审。体测项目提前按标准自测，视力等条件对照招录公告逐项核。公安专业科目重法律基础与警务实务，复习以官方大纲与公开法规文本为准。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n招录公告条件逐项核；体测提前达标训练；体检标准对照自查；大纲以官方发布为准。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n国家公务员局招考专题、公安部与各省公安厅招录公告。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-civil-province.md": "# 省考行测申论备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n各省公告大纲真题方向。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-computer-level2.md": "# 计算机二级备考地图:办公与Python\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n全国计算机等级考试二级分语言类与办公软件类，科目选择先看学校或单位认可口径，再看自身基础。办公类重在Word长文档、Excel函数与数据透视、PPT母版的实操速度，语言类重在程序设计基础与上机调试。大纲与样题以中国教育考试网发布为准，不买来路不明的题库承诺。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n科目认可口径先确认；大纲版本核对；操作题限时整套演练；报名节点盯考点公告。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n中国教育考试网计算机等级考试栏目、教育部考试院公开大纲。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-constructor.md": "# 一级建造师备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n法规管理实务考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-cpa.md": "# 注册会计师CPA备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n六科排期真题方向。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-doctor-license.md": "# 执业医师资格备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n笔试技能考点排期。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-gaokao-info.md": "# 高考报名志愿官方信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n教育考试院报名志愿节点索引。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-guokao-2027-tiaoji.md": "# 2027国考出分后调剂递补补录地图\n宝库原创整理加官方公开信息索引,2026-12-31。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年度国考笔试成绩预计2027年1月在中央机关及其直属机构考试录用公务员专题网站公布,首批面试名单与调剂公告、调剂职位表通常同步发布。没进首批面试名单不等于落榜,还有三条路。调剂:笔试成绩同时达到拟调剂职位与原报考职位的合格分数线,公共科目考试类别相同,符合拟调剂职位资格条件,未进入原职位面试名单,且只能申请1个调剂职位;设专业科目的,专业科目成绩还须达线且类别相同。调剂报名窗口短,出分前先按专业、学历、政治面貌、基层经历把可报方向筛好,窗口一开直接对照职位表下手,招录机关按分数从高到低确定调剂面试人选。递补:面试前有人放弃或资格复审不合格出现空缺时,招录机关按规定递补,保持报名预留手机号畅通,盯专题网站与招录机关官网通知。补充录用:招考期间出现空缺职位或新增用人需求时统一组织,公告与职位在专题网站发布,面向符合条件的考生公开报名。进面考生同步准备资格复审材料与面试确认,各系统面试时间不一,部委较早、税务海关多集中在2至3月,以招录机关面试公告为准。收费内部名额、包过调剂一律是骗局,只走专题网站。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n出分当天先查成绩再搜面试名单;调剂四条件逐条对照只报1个;预留手机号保持畅通等递补;补录盯专题网站公告;进面先办面试确认与资格复审。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n国家公务员局2027年度国考公告与专题网站公开信息;调剂、递补与补充录用规则以专题网站当期公告为准。核验日期2026-12-31,政策变化以官方最新发布为准。\n", "exam-ielts.md": "# 雅思备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n听读说写题型打法。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-jiaoshi-2027-province.md": "# 2027上半年教资笔试分省两批报名对照\n宝库原创整理加官方公开信息索引,2027-01-01。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先确认本省属1月8日批还是1月15日批;只走 ntce.neea.edu.cn 不代报;审核状态天天查、驳回立刻改;缴费成功才算报上;准考证3月1日起打印。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n教育部教育考试院《关于2027年中小学教师资格考试考务工作相关事项的通知》教考院函〔2026〕105号;浙江省、山东省、山西省、内蒙古、黑龙江省教育考试机构2026年12月26日至30日报名公告;湖北省教育考试院2026年12月30日报名通告;青海省教育招生考试院2026年12月28日报名通告。核验日期2027-01-01,政策变化以官方最新发布为准。\n", "exam-jiaoshi-2027-spring.md": "# 2027上半年教资笔试报名与备考地图\n宝库原创整理加官方公开信息索引,2026-12-29。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年上半年中小学教师资格考试笔试定于2027年3月6日举行。多省公告显示网上报名集中在1月8日10时至1月11日17时前后,审核与缴费随后数日截止,准考证3月1日起打印,成绩计划4月16日公布;但各省窗口并不完全一致,例如四川省公告为1月15日至18日报名。报名统一经中小学教师资格考试网 https://ntce.neea.edu.cn 进行,须本人填报,严禁委托他人代报。报考学段先核学历与在读年级条件:幼儿、小学、初中、高中、中职各学段科目组合不同,综合素质与教育知识为公共科目,初中高中另加学科知识。备考按公共科目保底、学科科目拉分排期:1月报名后先过一遍考试大纲与近三年真题题型分布,2月专题刷题加错题归因,考前两周整卷限时与主观题模板默写。笔试通过后上半年面试报名约在4月中下旬、面试5月中旬,具体以本省公告为准,普通话等级与认定材料提前备齐,避免笔试面试都过了卡在认定。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n本省报名窗口与审核方式查省教育考试院公告;学段学历条件核对;照片规格按系统要求准备;缴费后查支付状态确认报名成功;不找代报不买包过。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n中小学教师资格考试网 https://ntce.neea.edu.cn ;吉林、山西、内蒙古、江西、四川省教育考试院2027年上半年笔试公告(2026-12-18至2026-12-28发布)。核验日期2026-12-29,政策变化以官方最新发布为准。\n", "exam-kaoyan-2027-score.md": "# 2027考研1月底出分与复试调剂倒排\n宝库原创整理加官方公开信息索引,2026-12-31。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年全国硕士研究生招生考试初试已于2026年12月19日至20日结束。教育部《关于做好2027届全国普通高校毕业生就业工作的通知》(教就业〔2026〕4号)明确笔试成绩2027年1月底前发布,比往年2月中下旬明显提前,广东、云南、湖南、江苏、重庆等地已跟进表态1月底前公布。具体查分日期与入口以中国研究生招生信息网、报考院校所在省份教育招生考试机构与招生单位公告为准,注意按报考院校所在省的发布时间查分,不是报考点所在省。查分只认研招网 yz.chsi.com.cn、省级考试机构官网与招生单位研究生院官网,提前备好姓名、身份证号、准考证号与报名号,付费提前查分、改分一律是骗局。出分前这几周按估分分三档倒排:稳过线专心复试,专业课按目标院校复试范围重读并练口头表达,中英文自我介绍掐表脱稿;擦线复试与调剂两手准备,先列近两年有调剂名额的院校清单,调剂走研招网调剂服务系统;明显偏低及时转春招或二战规划。国家线与复试、调剂时间尚未公布,以教育部与招生单位正式通知为准,不把往年节奏当定论。寒假先把成绩单、学籍学历证明、四六级与获奖证明等盖章材料备齐,各校清单以复试细则为准。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n查分认准研招网与院校所在省考试机构;准考证号报名号提前存好;估分分三档倒排复试调剂春招;盖章材料寒假办齐;提前查分改分不信。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n教育部教就业〔2026〕4号通知;中国研究生招生信息网 https://yz.chsi.com.cn ;各省教育招生考试机构2026年12月公开表态。核验日期2026-12-31,政策变化以官方最新发布为准。\n", "exam-ncre-2027-march.md": "# 2027年3月计算机等级考试分省报名窗口地图\n宝库原创整理加官方公开信息索引,2027-01-01。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年上半年全国计算机等级考试(NCRE,第79次)开考时间为2027年3月27日至29日,部分省份安排在27日至28日,具体以准考证为准。报名不是全国同一天:各省级承办机构分别组织,窗口分三批。第一批2026年12月下旬已开:北京12月25日至29日,江苏、辽宁、重庆、福建、湖北、吉林、甘肃、广西、云南等多地12月24日起,内蒙古、贵州、四川、宁夏12月28日起,多地截止在2027年1月上中旬。第二批2027年1月上旬开:天津、山西、江西1月4日起,河北、广东、山东、海南、新疆1月5日起,陕西1月6日起,截止多在1月11日至13日。第三批3月初:黑龙江、西藏3月1日至8日,上海3月2日至5日,天津、辽宁、重庆另设3月1日起的第二阶段,但补报不代表所有考点科目都开放。报名只走官方系统 ncre-bm.neea.edu.cn(公网 ncre-bm.neea.cn),用ETEST通行证登录,选考点所在省份填报、上传证件照、缴费后回系统确认科目已支付;严禁委托他人代报。收费各省不一,如重庆一、二级100元每科,三、四级110元每科,以本省公告为准。考位先到先得,热门考点会提前报满,窗口一开先报再备考。准考证打印时间各省不一,如山东3月22日起,以本省与考点通知为准。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先查考点所在省报名窗口属哪一批;只走 ncre-bm.neea.edu.cn 官方系统不代报;缴费后回系统确认已支付;考位先抢热门考点;准考证时间盯本省通知。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n教育部教育考试院《关于做好2027年上半年全国计算机等级考试报名工作有关事宜的通知》教考院函〔2026〕98号;重庆市教育考试院2026年12月22日报名公告;威海市教育局2026年12月29日报考须知;中国教育考试网 https://ncre.neea.edu.cn 各省报名安排汇总。核验日期2027-01-01,政策变化以官方最新发布为准。\n", "exam-nurse-license.md": "# 护士执业资格备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n专业实务实践能力考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-public-institution.md": "# 事业单位联考备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n职测综应题型打法。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-putonghua.md": "# 普通话水平测试备考地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n普通话水平测试由读单音节字词、读多音节词语、朗读短文、命题说话四部分构成，教师资格认定等场景对等级有明确要求，以认定机构当年规定为准。备考先录音自测声母韵母与声调短板，方言区重点纠平翘舌、前后鼻音与边鼻音。命题说话提前准备通用素材框架，避免背诵腔与超时。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n等级要求查认定机构规定；报名只走官方测试站渠道；录音自测短板清单；命题说话计时演练。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n国家普通话水平测试网、教育部语言文字应用管理司公开信息、各地测试站公告。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-railway-recruit.md": "# 铁路局招聘备考地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n各铁路局集团招聘分校园招聘与社会招聘，岗位含机务、车务、工务、电务、供电等系统，专业对口度要求高。部分岗位对视力、色觉、身高与身体条件有明确标准，报考前对照公告自查，避免笔试通过后体检淘汰。信息只认中国铁路人才招聘网与各局官方公告，谨防收费包过骗局。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n专业对口先核对；体检标准提前自查；只走官方招聘渠道；不交任何包过费用。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n中国铁路人才招聘网、各铁路局集团有限公司公告。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-shengkao-2027-spring.md": "# 2027春季省考联考报名与选岗地图\n宝库原创整理加官方公开信息索引,2026-12-30。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年度省考分两个批次:广东、江苏、浙江、山东、北京、上海等单独组织省份多在2026年11至12月已完成报名或笔试;参加春季多省联考的省份公告预计2027年1至2月陆续发布,报名期约5至7天,公共科目笔试多在3月中旬前后同日举行,行测与申论一天考完,部分岗位另加专业科目。联考同日开考意味着只能选一个省份报考,目标省份先定死再备考。选岗顺序:先用职位表硬条件筛(学历学位、专业、政治面貌、应届身份、基层经历、户籍或生源地限制),再比较招录人数与历年进面分,最后看工作地点与服务年限。报名只走本省人事考试网、省人社厅或组织部官网,公告、职位表、准考证都在官方渠道;报名别拖到最后一天,资格初审退回要留修改时间,缴费成功才算报名完成。备考按3月中旬倒推:1月行测分模块限时加申论小题,2月整卷模考与错题归因,考前两周只做真题套卷与时政梳理。收费包过、内部名额一律是骗局。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先确认目标省属于联考还是单独组织;职位表硬条件逐项对照;报名缴费后截图留存;专业科目岗位单独排复习;只走官方渠道不交包过费。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n各省人事考试网与公务员主管部门2027年度招录公告;国家公务员局公开信息。联考节奏为近年规律整理,具体日期以本省公告为准。核验日期2026-12-30,政策变化以官方最新发布为准。\n", "exam-state-grid.md": "# 国家电网招聘备考地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n国家电网招聘分批进行，电工类考电路、电力系统、继电保护、高电压等专业课，非电工类考对应专业综合。报考单位与志愿顺序影响录取，提前研究各省公司招聘公告的专业目录与学历要求。笔试含公共与行业知识，面试重专业问答与岗位意愿，全部以国家电网人力资源招聘平台公告为准。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n专业目录与学历要求核对；志愿顺序慎重排序；专业课按大纲复习；只认官方招聘平台。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n国家电网有限公司人力资源招聘平台、各省电力公司公告。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "exam-teacher-recruit.md": "# 教师招聘笔试备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n教综学科面试打法。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-toefl.md": "# 托福备考地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n听读说写排期。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-zhongkao-info.md": "# 中考报名升学官方信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n各地教育局报名节点索引。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "exam-zikao-2027-april.md": "# 2027年4月自考分省报名窗口对照\n宝库原创整理加官方公开信息索引,2027-01-02。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年4月高等教育自学考试全国统考课程考试时间为4月10日至11日,10月考期为10月23日至24日(广东口径),依据教育部教育考试院教考院函〔2026〕74号。但报名窗口各省差很多,这是自考最容易错过的地方。江西:新生注册1月5日至15日(网上校验未通过者1月14日至15日工作时间到县区报名点现场注册),选报课程1月5日9时至25日17时,缴费1月5日至25日每日9时至21时,逾期视为放弃,报名走江西省教育考试院官网 jxeea.cn。浙江:4月考期报名1月11日至15日,考试4月10日至11日,报名公告浙江省教育考试院2026年12月16日已发布。广东:4月报名预计2月下旬至3月上旬(参照2026年2月26日起),广州工作表列2月23日至26日报名、3月2日至6日报考缴费,全省以当期报名报考须知为准;广东1月考期(1月9日至10日考试)报名已于2026年12月关闭且无补报名,错过的直接衔接4月考期。江苏4月考试同为4月10日至11日,报名通告看江苏省教育考试院。选课原则:每考期门数按复习时间定,先报专业核心课与公共课,教材按本省开考课程与使用教材通知核对版本,不买所谓内部答案与保过服务。准考证考前数日打印,以本省通知为准。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先确认本省报名窗口属1月批还是2月批;只走本省教育考试院官网报名缴费;缴费后回系统确认状态;选课按复习时间定门数;教材版本按本省通知核对。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n教育部教育考试院《关于印发〈2027年高等教育自学考试全国统考课程考试时间安排表〉的通知》教考院函〔2026〕74号;江西省教育考试院2027年4月自学考试报考简章公告2026年12月30日;浙江省教育考试院2027年4月自学考试报名公告2026年12月16日;广东省自学考试委员会办公室粤考办〔2026〕26号2026年12月15日。核验日期2027-01-02,政策变化以官方最新发布为准。\n", "excel-functions.md": "# Excel常用函数速查\n宝库原创整理,2026-12-26。\n## 汇总\nSUM求和;SUMIF单条件;SUMIFS多条件;COUNTIF/COUNTIFS计数;AVERAGEIF条件平均;SUBTOTAL筛选后汇总。\n## 查找\nXLOOKUP(新版)或INDEX+MATCH(兼容);VLOOKUP只查右侧列;查找不到用IFERROR兜底显示待补。\n## 文本\nLEFT/RIGHT/MID截取;TEXT格式化日期数字;TRIM去空格;CONCAT拼接。\n## 日期\nTODAY今天;DATEDIF算间隔;EOMONTH月末;NETWORKDAYS工作日。\n## 规矩\n一表一事、表头一行、不要合并单元格存数据、公式列锁定引用、原始数据与报表分开两张表。\n", "final-english.md": "# 大学英语期末复习地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n听力阅读翻译写作按校内题型排复习。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "final-gaoshu.md": "# 高数期末真题使用法\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n历年卷定位考点错题回炉模拟计时法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "final-politics.md": "# 思政期末考点整理法\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n按章节画框架背关键词答题分点法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "final-review.md": "# 期末复习方法:两周冲刺排表\n宝库原创整理,2026-12-26。\n## 第1-2天:定位\n找往年题/老师划的重点/课件目录,列考点清单并标掌握程度:会/半会/不会。\n## 第3-10天:回炉\n每天两门:先做题后看书,错题写清错因(概念/计算/审题),同类题连做3道。不会的考点回课件对应页,不通读全书。\n## 第11-13天:模拟\n按考试时长整卷计时,批改后只补丢分最大的两个考点。\n## 最后一天\n只看错题表与公式表,早睡。考场:先易后难,大题写步骤分。\n## 排表模板\n日期/科目/考点/题量/错题数/明日补什么。一行一天,贴墙上划掉。\n", "gaoshu-lower.md": "# 高数期末考点提纲(下册)\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。按通用教材章节整理,具体范围以任课老师通知为准。\n## 考点清单\n- 多元函数:偏导、全微分、复合与隐函数求导、方向导数与梯度、极值与拉格朗日乘数。\n- 重积分:二重积分直角/极坐标换序,三重积分投影法与柱面/球面坐标,先画区域再定限。\n- 曲线曲面积分:对弧长/坐标的曲线积分、格林公式、对面积/坐标的曲面积分、高斯与斯托克斯公式的适用条件。\n- 级数:正项级数判别、交错级数、幂级数收敛半径与和函数、傅里叶级数展开要点。\n## 题型打法\n计算题先判类型再套公式,换序题必画图;证明题写清定理条件;应用题先建模再积分,单位与量纲最后核一遍。\n## 自查表\n每章做往年题对应题,错题标注错因(概念/计算/定限/审题),考前只回炉错因表,不通读全书。\n", "gaoshu-outline.md": "# 高数期末考点提纲(上册)\n宝库原创整理,2026-12-26。按通用教材章节,具体以任课老师范围为准。\n## 考点\n极限:等价无穷小、洛必达、夹逼。导数:复合/隐函数/参数方程求导,微分。中值定理:罗尔/拉格朗日/柯西,证明题构造辅助函数。积分:换元/分部/有理函数,定积分应用面积体积。微分方程:一阶线性、二阶常系数。\n## 题型清单\n计算题保步骤分;证明题先写定理条件;应用题先画图定积分限。\n## 自查\n每章做往年题对应题,错题标注错因,考前只回炉错因表。\n", "gongkao-interview.md": "# 考公面试结构化框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n综合分析组织协调应急应变答题骨架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "gongkao-shenlun.md": "# 考公申论框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n归纳概括对策公文大作文结构原创框架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "guide-grad-2027-timeline.md": "# 2027届毕业生升学就业全年节点表\n宝库原创整理加官方公开信息索引,2026-12-31。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027届全国普通高校毕业生预计1299万人。教育部2026年12月印发《关于做好2027届全国普通高校毕业生就业工作的通知》(教就业〔2026〕4号),核心信号是升学与公共部门招录整体前移,给未上岸的人留出完整春招窗口。关键节点:硕士研究生笔试成绩2027年1月底前发布且扩大招生规模;专升本考试4月底前完成,报名由各省级教育考试机构安排、一般在考试前2至3个月;事业单位面向2027届招聘7月底前完成;第二学士学位招录7月底前完成,面向本科毕业后想转换专业方向的学生。基层项目继续实施特岗计划、西部计划、三支一扶、大学生乡村医生专项计划等,征兵入伍有精准征兵与绿色通道。用法:先定主线再排备线,考研党1月底出分后立刻分流复试调剂或春招,专升本考生盯本省报名公告别等4月,考编与第二学士学位把7月底当死线倒排。岗位与报名条件以各地各部门公告为准,就业信息优先走学校就业指导中心与教育部24365大学生就业服务平台,收费内推、付费保录一律警惕。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先定主线再排备线;1月底考研分流、4月底专升本、7月底事业编与第二学士学位;报名条件以各地公告为准;就业信息走学校与24365平台;收费保录不信。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n教育部《关于做好2027届全国普通高校毕业生就业工作的通知》教就业〔2026〕4号,2026年12月7日发布;教育部24365大学生就业服务平台公开信息。核验日期2026-12-31,政策变化以官方最新发布为准。\n", "guide-grassroots-projects.md": "# 选调生三支一扶西部计划特岗对比地图\n宝库原创整理加官方公开信息索引,2026-12-29。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n四条路线先分清身份:选调生是公务员招录的特殊通道,入职即公务员编制,多面向应届毕业生且常对党员、学生干部、校级荣誉有要求,先到基层锻炼再回机关;三支一扶是支教、支农、支医、帮扶乡村振兴,服务期2年,期满考核合格后多地可定向招录公务员、事业单位或在乡镇入编,政策逐省不同;西部计划是志愿服务,服务期1至3年一年一签,分乡村教育、乡村建设、健康乡村、基层青年工作等专项,服务满2年且考核合格后考研初试加分等优惠以当年政策为准;特岗计划面向中西部农村义务教育,服务期3年,期满考核合格且愿意留任可入编落实岗位。选择顺序:先看自己是否符合应届与政治面貌等硬条件,再看能否完整服务到期满(中途退出优惠全部作废),最后比较服务地、补贴与期满出口。报名只走官方渠道:选调生看各省组织部门与公务员招考公告,三支一扶看省人社厅,西部计划看共青团与学校团委,特岗看省教育厅,正规项目报名不收费,收费包过一律是骗局。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n硬条件逐项对照公告;完整服务期先自我确认;期满政策查本省当年文件不听口传;只走官方报名渠道不交包过费。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n人力资源社会保障部、教育部、共青团中央基层服务项目公开政策;甘肃省2025年三支一扶特岗西部计划统筹公告 https://zwfw.gansu.gov.cn/lintan/zxgg/art/2025/art_bdc10f4e01f14fcf81ac72f7296b0093.html ;各省组织、人社、教育、团委当年招募公告。核验日期2026-12-29,政策变化以官方最新发布为准。\n", "guide-shiye-2027-jan.md": "# 2027年1月事业单位公开招聘报名地图\n宝库原创整理加官方公开信息索引,2027-01-02。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n2027年1月是事业单位公开招聘的一个小高峰,卫健与教育系统多地同周开报,窗口短、笔试紧,适合2027届毕业生与择业期内未就业毕业生盯。南京市卫健委所属部分事业单位2027年公开招聘677名卫技人员(编内187名、编外490名),网上报名2026年12月30日9时至2027年1月6日16时,资格初审至1月7日22时,缴费确认至1月9日12时,笔试1月23日,报名走南京人事考试网 njrsks.net,公告文号宁事招公告（R）﹝2026﹞27号。柳州市教育系统面向普通高校招聘事业单位工作人员,招聘范围含2027届毕业生与择业期2年内未就业毕业生,网络报名2027年1月4日9时至1月8日16时,现场报名1月9日9时至11时在广西民族大学思源湖校区,每人限报一个岗位,资格证书须在1月4日前取得,公告柳州市教育局2026年12月30日发布、柳州市人社局网站刊载。江苏太仓市卫健系统2027年第一批公开招聘56名专业技术人员,网络报名1月4日9时至1月8日16时,资格初审至1月9日16时,缴费确认至1月11日12时,笔试初定1月23日上午,准考证1月18日9时起打印。共同打法:先用岗位表硬条件筛(学历专业、资格证书取得截止日、应届或择业期身份),材料原件复印件与学籍在线验证报告提前备齐,报名只走公告指定的官方报名系统,缴费成功才算报名完成,笔试1月23日这一批只剩三周、按岗位科目限时刷题加错题归因。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n先筛岗位表硬条件与证书取得截止日;只走公告指定官方报名系统;1月4日至8日窗口别拖最后一天;缴费确认单独记截止;1月23日笔试倒排三周复习。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n南京市卫生健康委员会宁事招公告（R）﹝2026﹞27号2026年12月28日;柳州市教育局、柳州市人力资源和社会保障局2026年12月30日招聘公告;太仓市卫生健康委员会2027年第一批公开招聘公告(苏州市人社局、太仓市人民政府网站刊载)。核验日期2027-01-02,政策变化以官方最新发布为准。\n", "guide-student-ticket-winter.md": "# 寒假返乡学生票与留校办事清单\n宝库原创整理加官方公开信息索引,2026-12-30。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n铁路学生票先核验后购票:在铁路12306官方App完成学生优惠资质核验,填写学校、家庭所在地与优惠区间,系统与学籍信息比对,通过后购票勾选学生票即可,进站刷身份证不用取纸质票。每学年(10月1日至次年9月30日)4次单程优惠,全年可用不限寒暑假,优惠区间限家庭所在地与院校所在地之间;普速硬座半价、硬卧为硬座部分半价加卧铺差价、动车组二等座7.5折,一等座商务座软卧无优惠。退票后优惠次数返还,改签规则以12306页面提示为准。寒假抢票用候补购票并多备日期与车次,起售时间按车站公告,第三方平台不比官方快还可能捆绑收费。留校同学提前办留校申请与宿舍登记,确认食堂、浴室、图书馆假期开放时间,贵重物品与证件随身或寄存,离校前断电关窗、食物清理,返校时间与辅导员报备。返乡路上证件与行李分开放,陌生人代买票、扫码领红包一律不理。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n12306先做资质核验再买票;优惠区间与剩余次数先查;候补加备选车次;留校申请与开放时间先确认;离校断电关窗清食物。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n中国铁路12306 https://www.12306.cn 学生票与资质核验公开说明;本校寒假留校与后勤服务通知。核验日期2026-12-30,政策变化以官方最新发布为准。\n", "internship-apply.md": "# 实习投递信息整理表\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n公司岗位截止笔试面试进度表模板。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "internship-report.md": "# 实习报告与实习总结模板\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。虚拟示例框架,内容填真实经历。\n## 结构\n一实习概况:单位、岗位、时间、指导人。二工作内容:按项目或周列任务,每项写做了什么、用什么工具、产出什么。三收获:技能、行业认知、协作方式各一条带事例。四问题与改进:遇到什么卡点、怎么解决、下次怎么做。\n## 量化写法\n处理多少数据、跟进多少单、文档多少页、效率提升多少;没有数字就写交付物清单。\n## 附件\n周报、成果截图打码版、鉴定表;涉及公司内部信息先确认可否外带。\n## 答辩准备\n一分钟讲清最有代表性的一项工作,预备追问数据来源与个人贡献。\n", "interview-qa.md": "# 面试问答准备表\n宝库原创整理,2026-12-26。\n## 自我介绍(1分钟)\n我是谁-做过什么-为什么适合这个岗位,三句讲完,细节留给追问。\n## 项目深挖\n每个项目备齐:背景/你的角色/难点/数据结果/复盘。数字与简历一致。\n## 常见题\n优缺点用事例、职业规划对齐岗位、离职/转专业原因正面表述。\n## 反问\n问团队结构、岗位前三个月目标、评价标准;不问网上能查到的。\n## 复盘\n面完当天记录问题与卡点,下一场前补齐。\n", "jiaozhi-interview.md": "# 教资面试试讲框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n导入新授巩固小结作业试讲骨架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "jiaozhi-subject.md": "# 教资学科知识复习地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n按学段学科拆考点与真题使用法原创整理。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "job-guide.md": "# 就业指南:校招全流程\n宝库原创整理,2026-12-26。\n## 时间表\n秋招8-11月主战场,春招2-4月补录。提前批看官网与学校就业网。\n## 网申\n简历一岗一版,关键词对齐职位描述;投递表记录公司/岗位/日期/状态/下一步。\n## 笔试面试\n行测与专业题分开练;面试用STAR讲经历:情境-任务-行动-结果,每段1分钟。\n## Offer比较\n总包构成/城市成本/成长空间/加班强度/违约金条款,白纸黑字看合同再签三方。\n## 避坑\n", "kaoyan-2028-year-plan.md": "# 2028考研全年规划地图:大三寒假起步\n宝库原创整理,2026-12-28。报名、初试等节点以教育部与研招网当年公告为准,下文月份为往年节奏参考,不作承诺。\n## 先定三件事\n专业方向先于学校:统考还是自命题、考数学还是396、专业课几门,决定全年书单。择校看近三年招生目录、拟录取最低分与报录比,只看一年容易误判。英语与数学是长线,寒假先测基线:英语做一套限时阅读,数学做一章基础题,记录正确率再排量。\n## 四阶段排期\n寒假到开学:定方向与目标院校梯队,英语单词与长难句,数学过完一轮基础概念。春季:数学强化刷题,英语阅读精读,专业课通读教材并做章节框架,政治只留时政习惯不抢时间。暑假:三科并行加专业课背诵或刷题,每周一次限时小测,错题按概念、计算、审题三类归因。秋季:报名节点盯研招网与报考点公告,真题整卷限时,政治系统复习,专业课模拟输出。冲刺期:只做整卷、错题回炉与作息对齐考试时段,不再开新资料。\n## 择校核查清单\n招生目录看科目代码是否变更,参考书目以目标院校官网为准。复试占比与差额比例决定初试要冲多高。调剂友好度、是否歧视本科背景只能看拟录取名单结构,不听传言。每个目标校留一个同科目备选,秋季报名前再收敛。\n## 每周自查\n本周各科实际小时与计划差多少,错题是否重做过,单词是否滚动复习。连续两周完不成计划先砍量保质,不靠熬夜补。\n## 来源\n研招网 https://yz.chsi.com.cn/ ;教育部2026年研考部署报道(初试与报名节点体例) https://yz.chsi.com.cn/kyzx/jybzc/202509/20250924/2293432113.html 核验2026-12-28。不搬运真题与教材原文。\n", "kaoyan-408.md": "# 考研408计算机综合考点地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n数据结构计组操作系统计网四科权重与复习顺序原创整理。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "kaoyan-english.md": "# 考研英语阅读方法框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。方法框架,真题与大纲以研招网及官方出版物为准。\n## 做题顺序\n先看题干划定位词(专名/数字/概念词),回原文定位句,读定位句前后两句,再看选项。\n## 选项排除\n无中生有、偷换概念、过度推断、与原文态度相反四类先排;正确项多为原文同义改写。\n## 时间分配\n阅读每篇控制在15到18分钟,生词不纠缠,长难句先抓主干主谓宾。\n## 复盘\n## 其他题型\n完形看上下文逻辑词,翻译先搭骨架再补修饰,写作提前备自己的框架并练到能默写。\n", "kaoyan-fushi.md": "# 考研初试后复试准备清单\n宝库原创整理,2026-12-27。节点以教育部、研招网与目标院校公告为准。\n## 先分三条路\n估分后分稳过、擦线、明显偏低三档:稳过专心复试;擦线复试与调剂两手准备;偏低及时转春招或二战规划,不空等出分。\n## 寒假先备材料\n身份证、初试准考证、学籍或学历证明、本科成绩单、政审表、四六级与获奖证明、简历。各校清单不同,先读目标院校复试细则再备,盖章材料寒假办好。\n## 复试练什么\n专业课按复试范围重读并能口头讲清;中英文自我介绍各备1分钟与2分钟版并掐表脱稿;英语每天开口10分钟;找同学当面试官录像回看,改掉卡顿与空话。\n## 调剂别临时抱佛脚\n调剂走研招网调剂服务系统,志愿锁定与开放时长以当年公告为准。寒假先做近两年有调剂名额院校清单与联系邮件模板,写清一志愿、分数与本科背景。\n## 来源\n研招网 https://yz.chsi.com.cn/ 核验2026-12-27;时间线参考近两年实际节点,2027年以官方公告为准。\n", "kaoyan-math.md": "# 考研数学复习框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。范围与题型以当年官方考试大纲为准。\n## 三阶段\n基础期:教材概念与例题过一遍,课后题独立做,公式自己推一遍。强化期:按题型专题训练,总结每类题的识别信号与标准步骤。冲刺期:整卷限时模拟,批改后只补丢分最大的两个模块。\n## 错题本\n每道错题记三行:错因、正确关键步、同类题链接。每周回炉一次,只看错题本不翻全书。\n## 计算能力\n每天保持手算量,步骤写全不跳步;草稿分区编号,方便检查。\n## 避坑\n", "kaoyan-politics.md": "# 考研政治时政整理框架\n宝库原创整理,2026-12-26。方法框架,具体时政以当年官方大纲与主流教材为准。\n## 整理表字段\n日期/事件一句话/涉及考点(马原/毛中特/史纲/思修/时政)/可能题型(选择/分析)/自己的一句评论。\n## 节奏\n每月整理一次,考前只看表不看原文;重大会议、重要讲话、周年纪念、科技成就、外交事件五类优先。\n## 分析题骨架\n观点句→原理→结合材料→落点(怎么做)。每类主题备一个万能落点段,考场按材料替换关键词。\n## 避坑\n不背来源不明的押题全文;时政只记结论与关键词;选择题错题回表补字段。\n", "kaoyan-school-choose.md": "# 考研择校信息核查指南\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n招生简章报录比复试线专业课大纲官方核查清单。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "kaoyan-zhengzhi-choice.md": "# 考研政治选择题打法\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n单选多选时政题排除法原创整理。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "lab-report.md": "# 实验报告模板与写法\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。虚拟示例结构,数据必须填自己实测值,不得编造。\n## 六段结构\n一实验目的:验证什么或测什么,一句话。二实验原理:公式与符号说明,图示电路或装置。三仪器与步骤:型号量程与关键操作。四数据记录:原始数据表保留位数与单位,涂改划线签名。五数据处理与误差分析:计算过程、图表、误差来源与改进。六结论与思考题。\n## 图表规矩\n图题在下表题在上,坐标轴标物理量与单位,拟合曲线说明方法。\n## 常见扣分\n数据位数乱、误差分析只写仪器误差、结论与数据对不上、抄袭同组数据。\n", "law-civil.md": "# 法学民法考点地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n总则物权合同侵权框架原创整理。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "law-exam.md": "# 法考复习路线\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n客观主观两阶段科目顺序与刷题法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "linear-algebra.md": "# 线性代数考点提纲\n宝库原创整理,2026-12-26。\n## 考点\n行列式:展开与化三角。矩阵:秩、逆、初等变换。向量组:线性相关、极大无关组。方程组:解的结构与通解。特征值:对角化条件。二次型:化标准形与正定判定。\n## 方法\n所有题先化行阶梯形看秩;证明题用定义与秩的不等式;计算题验算:逆矩阵乘回去、通解代回方程。\n## 易错\n秩的结论套错对象、特征向量漏重数、正定判定忘顺序主子式。\n", "marketing-plan.md": "# 营销策划框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。示例品牌为虚拟,数字为演示口径,落地按真实预算与平台规则调整。\n## 五步骨架\n一目标:曝光/线索/成交三选一为主指标,写清数值与周期。二人群:谁、在哪、痛点是什么,一句话画像。三信息:一句主张加三个证据点。四渠道:自有账号、校园社群、线下点位分工与节奏表。五预算与复盘:每渠道花多少、预期带来什么、每周看哪个数决定加减。\n## 内容节奏\n预热、首发、互动、转化、复盘五段,每段至少一件可转发素材。\n## 避坑\n", "math-modeling.md": "# 数学建模竞赛资料地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n模型算法论文写作备赛清单。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "medical-anatomy.md": "# 医学解剖复习地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n系统解剖按器官系统整理原创框架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "medical-physiology.md": "# 生理学生化复习地图\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n生理生化病理药理四科联系整理法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "official-cet-syllabus.md": "# 四六级官方大纲与样题索引\n来源:中国教育考试网四六级考试大纲公开信息。听力阅读写作翻译结构以官网当年为准,425分含义以官网分数解释为准。许可证:官方公开信息索引,不搬真题听力原文。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "official-computer-level.md": "# 计算机等级考试官方大纲索引\n来源:中国教育考试网全国计算机等级考试大纲与考试说明公开栏目,级别科目软件环境以官网当年为准。许可证:官方公开信息索引。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "official-gongkao-syllabus.md": "# 国考公共科目官方大纲索引\n来源:国家公务员局2026年度公共科目笔试考试大纲公开信息,2026-12-27核对。行测120分钟100分政治理论常识言语数量判断资料,申论180分钟100分三类职位。许可证:政府公开信息索引,不复制例题原文。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "official-jiaozhi-standard.md": "# 教师资格考试标准官方索引\n来源:中国教育考试网教师资格考试标准与大纲公开栏目。综合素质教育知识学科知识与面试标准以官网为准。许可证:官方公开信息索引。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "official-kaoyan-408-syllabus.md": "# 考研408官方大纲结构搬运索引\n来源:教育部教育考试院编考研408考试大纲公开结构(满分150,180分钟,数据结构45组成45操作系统35网络25,单选80综合70),经公开资料核对2026-12-27。许可证:官方大纲事实信息索引,原文以高等教育出版社大纲为准,不复制真题原文。\n## 用法\n按四科分值排时间,综合题限时整卷,错题按章节回大纲定位。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "open-mit-ocw-index.md": "# MIT开放课件CC授权索引\n来源:MIT OpenCourseWare https://openlearning.mit.edu/courses-programs/mit-opencourseware 许可证CC BY-NC-SA 4.0署名非商业相同方式共享。商城只索引链接不复制正文,不商用课件内容。推荐线代微积分算法概率电路。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "open-mooc-index.md": "# 中国大学MOOC开放课程索引\n来源:中国大学MOOC https://www.icourse163.org/about/aboutus.htm 承接教育部国家精品开放课程,课程免费学证书另付。只索引不搬视频课件,按学校科目搜高数线代数据结构机器学习。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "open-smartedu-higher.md": "# 国家高等教育智慧教育平台开放课程索引\n宝库原创整理加官方公开信息索引,2026-12-30。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n国家高等教育智慧教育平台是国家智慧教育公共服务平台的高等教育板块,由教育部主办、高等教育出版社建设运营,2022年3月28日上线,入口为 https://higher.smartedu.cn ,主门户为 https://www.smartedu.cn 。平台汇聚全国高校开放课程,可按课程名称、学科专业、开课高校、开课平台检索,也可看一流课程、热门课程与最新课程;除课程外还有教材、虚拟仿真实验、教师教研、研究生教育与课外成长等资源。用法三步:先按本校培养方案的课程名检索同名课,优先选国家级一流本科课程与双一流高校开课;再核对开课状态与课程周期,已结课的课仍可看大纲与资源但不能跟作业考试;最后把平台课当预习与补漏,不替代本校课堂与学分认定,学分转换以本校教务规定为准。寒假补基础优先高数、线代、大学物理、英语与专业导论,每门只跟一门主线,配合本校教材章节对照。平台课程免费开放,索要付费解锁的第三方链接不要点。\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n只从smartedu.cn官方入口进入;按课程名加学校检索;核对开课状态与周期;学分认定先问本校教务;付费解锁链接不点。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\n国家高等教育智慧教育平台 https://higher.smartedu.cn ;国家智慧教育公共服务平台 https://www.smartedu.cn ;教育部2022年平台上线公开报道。核验日期2026-12-30,政策变化以官方最新发布为准。\n", "open-uestc-courses.md": "# 电子科大开放课程清单索引\n来源:电子科技大学新闻网 https://news.uestc.edu.cn/info/1069/28776.htm 90门精品在线开放课程,线代等国家精品。只索引官方清单链接。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "operating-system.md": "# 操作系统考点提纲\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。\n## 进程与线程\n进程状态转换、PCB作用、进程与线程区别、临界区与信号量PV操作经典模型(生产者消费者/读者写者只记框架)。\n## 调度与死锁\n先来先服务/短作业优先/时间片轮转/优先级调度的周转时间计算;死锁四条件、银行家算法安全性检查步骤。\n## 内存管理\n分页与分段、快表与地址变换、页面置换(最佳/先进先出/最近最少使用)缺页次数计算、抖动与工作集概念。\n## 文件与磁盘\n文件分配方式、目录结构、磁盘调度算法寻道顺序计算。\n## 答题\n计算题列过程表,概念题用定义加例子,不只背名词。\n", "paper-format.md": "# 论文格式模板说明\n宝库原创整理,2026-12-26。第一原则:以本校教务处最新模板为准,本文是通用自查框架。\n## 顺序\n封面→诚信声明→中英文摘要与关键词→目录→正文(绪论/文献/方法/结果/讨论/结论)→参考文献→致谢→附录。\n## 逐项自查\n- 页眉页脚:页码从正文起算还是全册连续,按模板。\n- 标题层级:一级/二级/三级编号统一,不跳级。\n- 图表:图题在下、表题在上,编号按章,正文必须引用。\n- 参考文献:著录格式全册一种(GB/T 7714或学校指定),正文引用与文末一一对应。\n- 摘要:目的/方法/结果/结论四要素,300字左右,不出现图表编号。\n## 交稿前\n目录页码刷新、交叉引用更新、PDF导出后逐页看分页与孤行、文件名按学校要求。\n", "pcb-checklist.md": "# PCB检查清单:投板前逐项过\n宝库原创整理,2026-12-26。\n## 原理图\n电源网络、地网络、去耦电容、复位/时钟、接口保护、未连接引脚标记。\n## 布局布线\n线宽按电流,间距按板厂能力(常规不小于0.2mm量级,以下单板厂参数为准);高速/差分等长;电源平面完整;过孔避开焊盘中心(盘中孔需工艺支持)。\n## DRC与制造\n跑DRC清零或逐条确认;丝印不压焊盘;板框闭合;定位孔;拼板与工艺边;Gerber/钻孔文件齐套并用查看器打开核对层数。\n## 焊接与调试\nBOM位号与封装对应;极性标记;测试点预留;上电先限流测短路。\n", "ppt-defense.md": "# PPT答辩模板要点:10页讲清一个项目\n宝库原创整理,2026-12-26。\n## 10页骨架\n1 封面:题目+姓名+一句话结论。2 背景问题:谁在什么场景遇到什么痛。3 目标与指标:做成什么样算成功。4 方案总览:一张架构/流程图。5 关键做法一。6 关键做法二。7 数据证据:前后对比图。8 难点与解决。9 不足与下一步。10 总结与致谢。\n## 行动标题\n标题写结论不写栏目。差:数据分析。好:退货率下降3个百分点,主因是尺码表修正。\n## 每页规矩\n一页一个观点;字号不小于18;图占半页以上;页脚标数据来源与日期;讲稿每页3句话:这页结论、证据、过渡。\n## 答辩问答准备\n预演5问:为什么选这个方案/数据怎么来的/你个人贡献/失败过什么/再做一次改什么。每问答30秒,先结论后证据。\n", "probability.md": "# 概率论考点提纲\n宝库原创整理,2026-12-26。\n## 考点\n事件与条件概率、全概率与贝叶斯;常见分布:二项/泊松/均匀/指数/正态;二维分布与独立性;期望方差协方差;大数定律与中心极限定理应用。\n## 方法\n先定义随机变量再套分布;正态题标准化;贝叶斯题画树状图分清先验后验。\n## 易错\n独立与不相关混淆、方差公式漏平方、密度积分限写反。\n", "python-start.md": "# Python入门路线:四周计划\n宝库原创整理,2026-12-26。\n## 第1周\n变量/条件/循环/列表字典,每天10道小练习,装好编辑器与运行环境。\n## 第2周\n函数/文件读写/异常处理,做成绩统计小脚本。\n## 第3周\n常用库:os、json、requests概念,做文件批量改名与表格处理。\n## 第4周\n小项目:待办清单或数据可视化,写README,上传代码仓库。\n## 规矩\n报错先读最后一行;每学一个概念写一个例子;不复制粘贴不理解的代码。\n", "research-start.md": "# 科研入门:读论文与做汇报\n宝库原创整理,2026-12-26。\n## 三遍读法\n第一遍:标题摘要结论图,判断相关性。第二遍:方法与实验设计,标不懂的术语。第三遍:复现关键公式/数据,写批判性问题。\n## 笔记模板\n问题/方法/数据/结论/局限/对我的启发,一篇一页。\n## 组会汇报\n背景一句、方法一图、结果一表、问题一页,5-8页讲清,预备导师追问数据来源。\n## 工具\n文献管理软件统一存,命名:年份-作者-关键词。\n", "resume-template.md": "# 简历模板包:一页纸结构与逐行写法\n宝库原创整理,2026-12-26。适用:实习/校招/社招初版。\n## 结构(从上到下)\n1. 姓名+电话+邮箱+城市一行,不要照片墙和花哨图标(ATS机器先读)。\n2. 教育背景:学校/专业/学历/毕业年月,GPA靠前才写,主修课只写与岗位相关的3-5门。\n3. 实习/工作:公司-岗位-时间,每段3条成果句。\n4. 项目:项目名-角色-时间,写清你做了什么、用了什么、结果数字。\n5. 技能:分语言/工具/证书三行,只写能当场演示的。\n## 成果句公式(XYZ)\n做了X,用了Y,取得Z(数字)。例:用Excel透视表整理3000条订单,找出3类高频退货原因,推动退货率从8%降到5%。\n## 逐行检查\n- 每条以动词开头:负责/搭建/优化/分析/交付。\n- 数字带单位和对比:提升/降低/节省/覆盖多少人。\n- 删空话:吃苦耐劳、团队精神、熟练Office——换成证据。\n- 一页纸,边距适中,文件名:姓名-岗位-学校.pdf。\n## 常见扣分\n错别字、时间对不上、技能写精通却答不上、项目全是团队成果没有个人贡献。\n", "scholarship.md": "# 奖学金申请材料清单\n宝库原创整理,2026-12-26。以本校评定办法为准。\n## 材料\n成绩单、综测表、获奖证书、竞赛证明、志愿时长、任职证明、申请表与个人总结。\n## 归档法\n按学年建文件夹,证书扫描命名:日期-奖项-级别;平时随手存,评定时不抓瞎。\n## 个人总结骨架\n思想/学习/科研竞赛/社会工作/不足与计划,每段带数字与事例,不堆形容词。\n## 节点\n关注学院通知时间、公示期核对分数、有异议在公示期内提出。\n", "school-bnu-ruc-info.md": "# 北京师范大学中国人民大学信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n北京师范大学看教育学、心理学、地理学与汉语言文学，公费师范生政策含就业履约条款，签约前逐条读清。中国人民大学看法学、经济学、新闻传播与公共管理，人文社科强但工科选择少。两校推免与考研竞争激烈，夏令营、预推免、九推三个窗口分别盯学院通知。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n公费师范履约条款读清；学院夏令营通知单独盯；专业课自命题范围核实；京内生活成本预估。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n北京师范大学招生网、中国人民大学招生网、两校研究生院。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-buaa-bit-info.md": "# 北航北理工招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n航空兵器信息强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-csu-hnu-info.md": "# 中南湖大招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n医学工科强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-ecnu-scu-info.md": "# 华东师大华南理工信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n师范工科强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-fudan-nju-info.md": "# 复旦南大招生学科信息索引\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n文理医基础学科官网信息核查。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "school-hust-whu-info.md": "# 华科武大招生学科信息索引\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n两校官网招生院系实验室核查索引。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "school-info-211.md": "# 211与双一流学校信息指南\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n学科评估保研就业地域四维看校法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "school-info-985.md": "# 985高校信息核查指南\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n官网招生就业实验室信息官方核查清单。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "school-jlu-dlut-info.md": "# 吉大重大招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n综合工科强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-lzu-zzu-info.md": "# 兰州大学郑州大学招生学科信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n兰州大学看草学、生态、化学、大气科学等优势学科与萃英学院培养方式，郑州大学看临床医学、材料、化学与法学等方向。两校都要分清本科招生、研究生招生、继续教育三个入口，专业组与选科要求以当年招生章程为准。考研择校额外核对自命题科目、参考书目、复试差额与调剂来源，本科背景只看拟录取名单结构不听传言。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n招生章程与专业组核过；近三年录取位次只作区间参考；研究生目录科目代码未变更；校区与住宿以官网说明为准。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n兰州大学招生网、郑州大学招生网、两校研究生院与研招网当年目录。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-muc-nudt-info.md": "# 中央民族大学国防科技大学信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n## 来源\n中央民族大学招生网、国防科技大学招生信息网、教育部阳光高考平台。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-nankai-tju-info.md": "# 南开天大招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n综合工科强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-ouc-nwafu-info.md": "# 中国海洋大学西北农林科技大学信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n中国海洋大学重点看海洋科学、水产、食品科学与工程，西北农林科技大学重点看农学、园艺、植物保护、林学与葡萄酒工程。特色院校的强项集中在行业学科，报考前先确认自己是否接受行业就业半径，再比较综合排名。保研与考研都要核对学院层面的推免名额、夏令营通知和专业课考试范围。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n特色学科与就业行业匹配；学院官网通知单独收藏；实验实践条件核实；跨校区安排确认。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n中国海洋大学本科招生网、西北农林科技大学招生网、两校研究生院。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-scu-sysu-info.md": "# 川大中山招生学科信息索引\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n医学综合强校官网信息核查。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "school-swupl-cufe-info.md": "# 西南政法中央财经招生学科信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n西南政法大学看民商法、经济法、刑法等法学方向，中央财经大学看金融、会计、财政与保险精算。专门院校校友行业集中，但转专业空间与学科广度小于综合大学，报考前确认专业意愿强度。法考与注册会计师等职业资格通过情况只看学校公开数据，不采信培训机构口径。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n专业意愿先确认再报考；职业资格数据查学校公开口径；转专业规则看章程；行业就业城市匹配。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n西南政法大学招生网、中央财经大学招生网、司法部与中注协公开信息。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-tongji-seu-info.md": "# 同济东南招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n建筑土木交通强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-transfer.md": "# 转专业与辅修信息指南\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n政策绩点门槛时间节点核查清单。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "school-tsinghua-pku-info.md": "# 清华北大招生学科信息索引\n来源:两校官网公开招生院系信息索引,分数专业以当年招生简章为准。核查:本科招生网研究生招生网院系师资实验室就业报告。原创索引不搬宣传原文。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "school-uestc-xidian-info.md": "# 电子科大西电信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n电子信息强校官网核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-xjtu-hit-info.md": "# 西交哈工大招生学科信息索引\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n电气航天工科强校官网信息核查。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "school-xmu-sdu-info.md": "# 厦大山大招生学科信息索引\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n综合强校官网招生核查。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "school-ynu-xju-info.md": "# 云南大学新疆大学招生学科信息索引\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n云南大学看生态学、民族学、政治学与生物学，新疆大学看数学、化学工程、计算机与马克思主义理论等方向。西部院校报考要把区位、气候、交通成本与学科实力一起算，考研调剂时也要核对是否接受跨区调剂与复试形式。奖助学金与少数民族骨干计划等专项政策以当年文件为准。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n区位成本算进总账；专项计划资格核实；调剂政策看当年通知；学科评估只看目标专业。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n云南大学招生网、新疆大学招生网、研招网调剂系统公告。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "school-zju-sjtu-info.md": "# 浙大上交招生学科信息索引\n来源:两校官网公开信息索引。核查招生专业组转专业保研就业地域实习。原创索引。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "spring-recruit-winter.md": "# 寒假春招与暑期实习准备表\n宝库原创整理,2026-12-27。岗位开放与截止以各企业官方招聘公告为准。\n## 四阶段排期\n12月-1月盘点经历、定1-2个目标岗位、简历定型;2月-3月中集中网申与笔试;3月下旬-4月密集面试复盘;4月下旬-5月补录与offer比较。暑期实习提前批常与春招同步,大三同学同表推进。\n## 寒假四件产物\n经历素材库(实习周报、课程项目、竞赛材料、作品链接);一页纸简历(动作+范围+结果,删负责/参与空话);6条目标岗位摘要(硬门槛、已有证据、缺口);投递台账(公司、岗位、截止、状态、下一步)。\n## 每周验收\n不按每天学几小时打卡,按每周交1份可验收产物:简历定稿、笔试错题本、3段2分钟面试录音、投递台账更新。被走亲访友打断就吃缓冲,不写明天加倍补回。\n## 来源\n节奏参考2026年12月公开校招规划文章并原创改写,核验2026-12-27;具体企业节点查官方招聘页。\n", "subject-accounting-intermediate.md": "# 中级财务会计考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n中级财务会计按要素推进:货币资金与应收款项、存货、固定资产与无形资产、金融资产、负债、所有者权益、收入与财务报告。重点掌握确认计量条件、分录逻辑与报表勾稽，准则更新以财政部发布为准。练习用完整业务链做分录，不背孤立条目。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n确认计量条件说清；分录借贷平衡；报表勾稽核对；准则版本核对。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n财政部会计准则公开文本、开放课程中级财务会计课件。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-analog-circuit.md": "# 模拟电子技术考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n放大电路反馈运放考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-artificial-intelligence.md": "# 人工智能导论考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n人工智能导论覆盖搜索算法、知识表示与推理、机器学习初步、自然语言处理与计算机视觉概览。重点掌握启发式搜索与A星算法、谓词逻辑与归结推理、产生式系统与专家系统结构。概念题要能区分符号主义与连接主义路线，论述题结合具体应用场景不空谈。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n搜索算法能手算过程；逻辑推理步骤完整；概念区分有例子；论述落到场景。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n开放课程人工智能公开课件、目标院校考试大纲。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-automatic-control.md": "# 自动控制原理考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n传递函数稳定性考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-biochemistry.md": "# 生物化学考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n代谢分子生物考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-biology.md": "# 普通生物学考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n细胞遗传生态进化考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-chemical-principle.md": "# 化工原理考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n化工原理按单元操作组织:流体输送、传热、蒸发、吸收、精馏、干燥。重点掌握伯努利方程应用、传热速率方程与换热器计算、吸收与精馏的物料衡算和理论板概念。计算题统一单位、先列衡算式再代数，图表查取注明来源。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n衡算式先行；单位统一复核；理论板概念清；查图注明条件。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n目标院校考试大纲、开放课程化工原理公开课件。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-chemistry.md": "# 大学化学考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n热力学动力学电化学考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-communication-principle.md": "# 通信原理考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n通信原理主线是信源编码、信道编码、调制解调、信道与噪声、同步技术。重点掌握模拟与数字调制方式比较、抽样定理与量化、差错控制编码原理、误码率分析思路。公式题先画系统框图再列式，单位与带宽计算单独复核。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n调制方式对比表默写；抽样量化计算熟练；误码率推导思路清；框图与公式对应。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n目标院校考试大纲、开放课程通信原理公开课件。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-compiler.md": "# 编译原理考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n编译原理主线是词法分析、语法分析、语义分析与中间代码、代码优化、目标代码生成。重点掌握正则式与有限自动机、LL与LR分析表构造、属性文法与语法制导翻译、中间代码形式与基本块优化。期末与考研自命题常考分析表手算与文法改造，练习时限时手写全过程。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n自动机转换能手算；分析表构造不出错；属性文法会写翻译方案；优化方法说清适用条件。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n目标院校考试大纲、开放课程编译原理公开课件索引。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-computer-organization.md": "# 计算机组成原理考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n数据表示运算存储指令流水线考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-data-structure-open.md": "# 数据结构开放课件索引\n来源:官方408大纲结构加MOOC开放课程索引。线性表树图查找排序原创地图,真题不搬原文。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "subject-database.md": "# 数据库系统考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n关系模型SQL范式事务索引考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-digital-circuit.md": "# 数字电子技术考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n逻辑代数组合时序电路考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-discrete-math.md": "# 离散数学考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n逻辑图论代数考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-economics.md": "# 经济学原理考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n微观宏观核心模型考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-education.md": "# 教育学考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n教育原理中外教育史考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-finance.md": "# 金融学考研考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n货币银行国际金融考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-fluid-mechanics.md": "# 流体力学考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n伯努利雷诺考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-gaoshu-open.md": "# 高数开放课件与考点索引\n来源:中国大学MOOC/MIT OCW索引加宝库原创考点。极限导数积分级数微分方程,真题只合法渠道限时定位不搬原文。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "subject-japanese.md": "# 日语能力考备考地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n词汇语法阅读听力排期。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-journalism.md": "# 新闻传播考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n传播理论新闻实务考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-law-master.md": "# 法硕考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n民法刑法宪法法理考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-law-open.md": "# 法学公开法规资料索引\n来源:国家法律法规数据库等政府公开法规文本索引,民法典刑法行政法以官方公布文本为准。只索引条文定位与原创考点,不搬教材解析。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "subject-linear-algebra.md": "# 线性代数考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n行列式矩阵特征值考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-linear-open.md": "# 线性代数开放课件索引\n来源:MIT OCW CC BY-NC-SA索引,电子科大线代国家精品MOOC索引。矩阵向量特征值二次型原创地图。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "subject-machine-learning.md": "# 机器学习基础考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n机器学习基础先分清监督、无监督与强化学习，再按任务掌握线性模型、决策树、支持向量机、聚类与降维。评估环节重点是训练验证测试划分、交叉验证、过拟合与正则化、分类指标的选择。动手练习用公开数据集做完整流程，记录数据清洗与特征处理决策，不只调参看分数。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n数据划分不泄漏；指标与任务匹配；过拟合诊断有方法；实验记录可复现。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n开放课程机器学习公开课件、公开数据集官方文档。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-management-exam.md": "# 考研管理类联考地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n数学逻辑写作三科打法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-management.md": "# 管理学原理考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n计划组织领导控制框架。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-material-mechanics.md": "# 材料力学考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n拉压弯扭组合变形考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-medical-kaoyan.md": "# 医学考研西综地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n生理生化病理内科外科排期。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-medical-open.md": "# 医学基础开放资料索引\n来源:各校教学大纲公开信息与MOOC索引。系统解剖生理生化考点原创地图,教材真题不搬。\n## 自查\n来源许可证已注,官方当年文件优先,版权真题教材不搬原文只索引原创整理。\n", "subject-network.md": "# 计算机网络考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n分层协议考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-nursing.md": "# 护理考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n护理学基础内科外科考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-operating-system.md": "# 操作系统考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n进程内存文件考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-organic-chemistry.md": "# 有机化学考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n官能团反应机理考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-pharmacy.md": "# 药学考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n药理药剂药物化学考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-power-system.md": "# 电力系统分析考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n电力系统分析分稳态与暂态:潮流计算、短路电流计算、静态与暂态稳定。重点掌握标幺值换算、节点导纳矩阵、牛顿拉夫逊法思路、对称分量法与不对称短路、等面积定则。计算题步骤分占比高，基准值与接线图先写清再算。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n标幺值换算无误；导纳矩阵构造熟练；对称分量法会用；稳定判据说清。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n目标院校考试大纲、电网招聘考试大纲公开信息。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-probability.md": "# 概率论数理统计考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n分布估计检验考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-psychology.md": "# 心理学考研考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n普通实验统计测量考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-signal-system.md": "# 信号与系统考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n傅里叶拉普拉斯考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "subject-software-engineering.md": "# 软件工程考点地图\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n软件工程按生命周期组织:可行性与需求分析、概要与详细设计、编码、测试、维护与项目管理。重点掌握数据流图与用例建模、结构化与面向对象设计、黑白盒测试用例设计、软件度量与风险管理。课程设计文档要与考点对应，需求规格、设计说明书、测试报告三件套齐全。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n## 来源\n开放课程软件工程公开课件、目标院校课程大纲。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "subject-structural-mechanics.md": "# 结构力学考点地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n静定超静定影响线考点。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-tem8.md": "# 英语专四专八备考地图\n来源:宝库原创整理+官方公开信息索引(招生/大纲以学校官网、研招网、教育部考试院当年发布为准),2026-12-27。不搬运版权真题教材原文。\n## 适用\n听力阅读写作翻译题型打法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测,公式术语默写过关再刷题。\n## 历年真题使用法\n只用合法公开渠道历年卷定位:限时整卷,统计丢分模块,错题记错因关键步,一周后重做同类。不搬运不售卖真题原文。\n## 复习排期\n基础一遍,专题补弱,冲刺整卷模拟;每天错题回炉,每周一次限时自测并记录分数曲线。\n## 自查清单\n大纲核过,错题清零,模拟计时达标,证件用品备齐,报名节点以官方通知为准。\n", "subject-thermodynamics.md": "# 工程热力学考点地图\n来源:宝库原创整理加官方公开信息索引(招生大纲以学校官网研招网教育部考试院中国教育考试网当年发布为准),2026-12-27。合法公开搬运仅限官方大纲结构与公开信息索引,不搬版权真题教材原文。\n## 适用\n循环熵焓考点。先核官方大纲本校通知再排复习。\n## 考点地图\n章节一级考点标高频易错可放弃,概念例题自测公式术语默写。\n## 历年真题方向\n合法公开渠道整卷限时,统计丢分模块错题错因一周重做,不售卖真题原文。\n## 排期\n基础专题冲刺每天错题回炉每周限时自测记录分数。\n## 自查\n大纲核过错题清零模拟达标报名节点官方为准。\n", "teacher-cert.md": "# 教师资格证备考框架\n来源:宝库原创整理(方法框架/虚拟示例,不搬运教材与真题全文),2026-12-26。报考条件、科目与大纲以中国教育考试网当年公告为准。\n## 三科顺序\n先教育知识与能力(记忆量大,早启动),再综合素质(作文与法规),学科知识与教学能力结合本专业教材与教案模板。\n## 记忆法\n教育学心理学概念用思维导图串联,每章自己出三道题自测;法规条文记关键词与适用场景,不逐字背。\n## 作文与教案\n作文备教育主题素材框架(观点加事例加落点);教案模板练熟:教学目标、重难点、过程、板书、作业五部分。\n## 面试\n结构化问答先表态再分点,试讲控制时间并有互动设计,答辩诚实补不足。\n", "template-course-design.md": "# 课程设计报告模板与写法\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n课程设计报告标准结构:任务与需求分析、总体设计、详细设计与实现、测试与结果分析、总结与参考文献。设计部分用图表说明模块划分与数据流，实现部分贴关键代码并解释设计决策，测试部分给用例表与结果截图说明。页数与格式以本校模板为准，图表编号与引用一一对应。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n本校格式模板先行；图表编号对应引用；测试用例成表；参考文献格式统一。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n本校课程设计任务书与格式规范、宝库原创结构整理。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "template-opening-report.md": "# 开题报告模板与写法\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n开题报告五部分:选题背景与意义、国内外研究现状、研究内容与方法、技术路线与可行性、进度安排与预期成果。文献综述按主题归类评述不罗列，方法部分写清数据来源与分析工具，进度表细化到月并留缓冲。答辩前准备选题价值、方法可行性、创新点三个高频问题。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n综述按主题归类；方法可落地验证；进度留缓冲期；三问答辩稿备好。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\n本校开题报告规范、宝库原创结构整理。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "thesis-defense.md": "# 毕业论文答辩问题库框架\n来源:宝库原创整理(方法框架/考点地图/虚拟示例,不搬运版权真题原文),2026-12-27。考试范围题型学校信息以官方大纲招生简章学校官网当年发布为准。\n## 适用\n选题方法创新不足高频问题准备法。先核官方大纲与本校通知,再按本文排复习。\n## 考点地图\n按章节列一级考点,标注高频/易错/可放弃三档;每章先概念后例题再自测。\n## 历年真题使用法\n只用合法公开渠道获取的历年卷做定位:限时整卷,统计丢分模块,错题记错因与关键步,一周后重做同类题。不搬运不售卖真题原文。\n## 复习排期\n基础过一遍,专题补弱,冲刺整卷模拟;每天留错题回炉时间。\n## 自查清单\n大纲核过,错题清零,公式/术语默写,模拟计时达标,考场用品与证件备齐。\n", "tutorial-git-github.md": "# Git与GitHub协作入门教程\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\nGit入门掌握init、add、commit、push、pull五命令与分支合并概念，提交信息写清做了什么。协作流程用分支加拉取请求，冲突时先看清双方改动再合并，不强推覆盖他人工作。敏感信息不进仓库，.gitignore先行配置，重要版本打标签留档。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n提交信息可读；分支协作不直推主干；冲突手动核对；密钥不入仓库。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\nGit官方文档、GitHub官方帮助文档。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "tutorial-latex-thesis.md": "# LaTeX论文排版入门教程\n宝库原创整理加官方公开信息索引,2026-12-28。招生、考试与政策节点以学校官网、研招网、教育部及考试主管部门当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\nLaTeX写论文先用学校官方模板，没有模板时用ctex文档类起步。掌握章节、图表浮动体、公式编号、参考文献BibTeX四件套，编译报错先看日志第一条。中文排版注意字体与行距设置，投稿期刊时换期刊模板只改正文不动结构。版本管理配合Git保存源文件。\n## 打法与排期\n先核官方大纲与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测,错题按概念不清、方法不熟、审题失误三类归因,下一周先清错题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占练习时间。\n## 自查清单\n学校模板优先；编译日志看首错；图表引用自动编号；源文件版本管理。报名与材料节点提前一周确认,证件与照片规格按公告准备。\n## 来源\nCTeX宏集官方文档、学校论文格式规范。核验日期2026-12-28,政策变化以官方最新发布为准。\n", "tutorial-literature-search.md": "# 毕业论文文献检索与引用核查教程\n宝库原创整理加官方公开信息索引,2026-12-29。招生、考试与政策节点以主管部门与本省当年发布为准,本文为核查与复习地图,不搬运版权真题与教材原文,不承诺录取与通过结果。\n## 核心地图\n## 打法与排期\n先核官方公告与本校通知,再按基础、专题、冲刺三段排期。每周留一次限时自测或进度复盘,问题按条件不清、方法不熟、材料不齐三类归因,下一周先清旧问题再开新内容。资料只留一套主线加官方索引,避免多头收集挤占执行时间。\n## 自查清单\n检索式与命中数留记录;条目字段逐条核对;引用只引读过的原文;AI给的文献回数据库验存在;正文与文末一一对应。关键节点提前一周确认,证件与材料规格按公告准备。\n## 来源\nGB/T 7714-2015信息与文献参考文献著录规则;本校毕业论文格式规范;学校图书馆数据库使用指南。核验日期2026-12-29,政策变化以官方最新发布为准。\n", "winter-break-study-plan.md": "# 寒假学习与补考复习计划表\n宝库原创整理,2026-12-28。补考时间与范围以本校教务通知为准。\n## 先分轻重\n有补考的科目排第一:先找往年卷面结构与老师划的范围,按章节列考点,每天一章加限时题。没有补考的只选一个主目标:四六级、考研基础、编程或考证,贪多等于没学。实习与春招准备单独占半天,不和学习混排。\n## 四周模板\n第一周:休整加摸底,补考科目做一套自测找漏洞,主目标定教材与每日量。第二到三周:上午补考或主目标两小时,下午技能或阅读一小时,晚上错题与单词半小时,其余时间自由。第四周:补考整卷限时两次,主目标做阶段自测,整理开学要带的证件、成绩单与材料。\n## 每天只记三行\n今天完成了什么,卡在哪一步,明天第一件事是什么。记录越短越能坚持,连续断三天就把每日量减半重启,不补欠账。\n## 开学衔接\n提前一周调作息到上课节奏,查选课与补考考场安排,教材与实验服等用品列清单。寒假成果留一份自测分数或作品,开学能直接接上。\n## 来源\n宝库原创方法整理;补考与选课节点以本校教务系统公告为准,核验2026-12-28。\n", "word-thesis.md": "# Word排版速查\n宝库原创整理,2026-12-26。\n## 四件套\n1 样式:标题1/2/3与正文样式统一改,不逐段调字号。2 目录:引用-目录自动生成,改文后更新域。3 页码:分节控制封面无页码、正文起算。4 题注:图/表编号自动,正文交叉引用。\n## 常见问题\n空白页多是分节符;目录页码不对先更新域;图片乱跑改嵌入型;参考文献编号用自动编号。\n## 交稿\n导出PDF逐页检查,字体嵌入,文件名规范。\n"};
const RESOURCE_SEED = [
  {resource_id:'seed-samples',title:'宝库18类成品样例合集',cat:'模板',subject:'简历/PPT/论文/CAD/PCB',desc:'官方样例,看成品标准再下单或照着做。',link:'/samples',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T00:00:00.000Z'},
  {resource_id:'seed-flow',title:'下单到交付全流程说明',cat:'指南',subject:'接单',desc:'报价、付款、密钥、交付、售后一次看清。',link:'/flow',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T00:00:00.000Z'},
  {resource_id:'seed-services',title:'12类服务价格与交付清单',cat:'指南',subject:'接单',desc:'每类多少钱、交什么、改几次。',link:'/services',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T00:00:00.000Z'},
  {resource_id:'seed-lib-resume-template',title:'简历模板包:一页纸结构与逐行写法',cat:'模板',subject:'简历/求职',desc:'ATS单栏一页纸:教育/实习/项目/技能顺序,XYZ量化句式,逐行可套。',link:'/resources/resume-template.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-ppt-defense',title:'PPT答辩模板要点:10页讲清一个项目',cat:'模板',subject:'PPT/答辩',desc:'答辩10页骨架:问题-方案-证据-结果,每页行动标题写法。',link:'/resources/ppt-defense.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-paper-format',title:'论文格式模板说明:学校模板先行',cat:'模板',subject:'论文/格式',desc:'封面/摘要/目录/正文/参考文献逐项格式与自查表。',link:'/resources/paper-format.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-excel-functions',title:'Excel常用函数速查:20个够用',cat:'教程',subject:'Excel/办公',desc:'SUMIFS/VLOOKUP/XLOOKUP/IFERROR/文本日期函数速查表。',link:'/resources/excel-functions.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-cad-annotation',title:'CAD标注速查:尺寸公差粗糙度',cat:'教程',subject:'CAD/工科',desc:'尺寸链/配合公差/形位公差/表面粗糙度标注要点。',link:'/resources/cad-annotation.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-pcb-checklist',title:'PCB检查清单:投板前逐项过',cat:'教程',subject:'PCB/电子',desc:'原理图到Gerber:DRC/线宽间距/丝印/拼板检查表。',link:'/resources/pcb-checklist.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-kaoyan-politics',title:'考研政治时政整理框架',cat:'笔记',subject:'考研/政治',desc:'按月份/主题整理时政的方法框架,不搬运押题全文。',link:'/resources/kaoyan-politics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-cet-vocab',title:'四六级高频词表框架与背法',cat:'笔记',subject:'英语/四六级',desc:'按主题分组背高频词的方法与自测表,词表以官方大纲为准。',link:'/resources/cet-vocab.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-final-review',title:'期末复习方法:两周冲刺排表',cat:'指南',subject:'期末/复习',desc:'两周排表法:真题定位-错题回炉-模拟计时。',link:'/resources/final-review.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-course-selection',title:'选课指南:学分绩点与时间表',cat:'指南',subject:'选课/校园',desc:'选课优先级:必修链/绩点/时间冲突/老师口碑核实法。',link:'/resources/course-selection.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-baoyan-guide',title:'保研指南:时间线与材料清单',cat:'指南',subject:'保研/升学',desc:'大一到大三时间线/夏令营/预推免材料清单。',link:'/resources/baoyan-guide.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-job-guide',title:'就业指南:校招全流程',cat:'指南',subject:'就业/校招',desc:'网申-笔试-面试-offer全流程与时间表。',link:'/resources/job-guide.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-gaoshu-outline',title:'高数期末考点提纲:上册',cat:'笔记',subject:'高数/数学',desc:'极限导数积分中值定理考点与题型清单。',link:'/resources/gaoshu-outline.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-linear-algebra',title:'线性代数考点提纲',cat:'笔记',subject:'线代/数学',desc:'行列式矩阵向量组特征值考点清单。',link:'/resources/linear-algebra.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-probability',title:'概率论考点提纲',cat:'笔记',subject:'概率/数学',desc:'分布/期望方差/大数定律中心极限定理清单。',link:'/resources/probability.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-python-start',title:'Python入门路线:四周计划',cat:'教程',subject:'Python/编程',desc:'四周从语法到小项目,每天任务清单。',link:'/resources/python-start.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-word-thesis',title:'Word排版速查:论文与报告',cat:'教程',subject:'Word/办公',desc:'样式/目录/页码/图表题注四件套。',link:'/resources/word-thesis.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-interview-qa',title:'面试问答准备表',cat:'指南',subject:'面试/求职',desc:'自我介绍/项目深挖/反问环节准备框架。',link:'/resources/interview-qa.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-scholarship',title:'奖学金申请材料清单',cat:'指南',subject:'奖学金/校园',desc:'综测/成绩/竞赛/志愿材料归档法。',link:'/resources/scholarship.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-dorm-life',title:'宿舍生活与校园办事清单',cat:'指南',subject:'校园/生活',desc:'报到/校园卡/医保/快递/维修办事入口清单框架。',link:'/resources/dorm-life.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-research-start',title:'科研入门:读论文与做汇报',cat:'教程',subject:'科研/论文',desc:'三遍读论文法与组会汇报骨架。',link:'/resources/research-start.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-contest-guide',title:'学科竞赛备赛清单',cat:'指南',subject:'竞赛/校园',desc:'建模/电子设计/创新创业备赛节奏。',link:'/resources/contest-guide.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-english-speaking',title:'英语口语练习计划:30天',cat:'教程',subject:'英语/口语',desc:'每天20分钟跟读复述对话计划。',link:'/resources/english-speaking.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-data-analysis',title:'数据分析入门:表格到图表',cat:'教程',subject:'数据/Excel',desc:'清洗-透视-图表-结论四步法。',link:'/resources/data-analysis.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-yz',title:'研招网:考研报名与院校信息官方入口',cat:'指南',subject:'考研',desc:'中国研究生招生信息网官方入口,报名/院校/政策以此为准。来源:研招网,核验2026-12-26。',link:'https://yz.chsi.com.cn/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-cet',title:'四六级官网:报名与成绩官方入口',cat:'指南',subject:'英语/四六级',desc:'全国大学英语四六级考试官方入口。来源:中国教育考试网,核验2026-12-26。',link:'https://cet.neea.edu.cn/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-icourse',title:'中国大学MOOC:高校开放课程',cat:'课件',subject:'开放课程',desc:'高校在线开放课程平台,免费选课学习。来源:中国大学MOOC,核验2026-12-26。',link:'https://www.icourse163.org/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-xuetang',title:'学堂在线:清华等高校开放课程',cat:'课件',subject:'开放课程',desc:'高校慕课平台。来源:学堂在线,核验2026-12-26。',link:'https://www.xuetangx.com/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-mit-ocw',title:'MIT OpenCourseWare:麻省理工开放课件',cat:'课件',subject:'开放课程',desc:'MIT课程讲义/作业/考试免费开放,CC BY-NC-SA。来源:MIT OCW,核验2026-12-26。',link:'https://ocw.mit.edu/pages/get-started/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-openstax',title:'OpenStax:免费开放教材',cat:'课件',subject:'教材',desc:'莱斯大学开放教材,数学/物理/生物等免费下载。来源:OpenStax,核验2026-12-26。',link:'https://openstax.org/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-khan',title:'可汗学院:数学科学免费课程',cat:'课件',subject:'开放课程',desc:'Khan Academy免费课程与练习。来源:Khan Academy,核验2026-12-26。',link:'https://www.khanacademy.org/',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-ext-cet-outline',title:'四六级考试大纲公开文本',cat:'真题',subject:'英语/四六级',desc:'大纲结构/题型/分值公开文本,备考先看大纲。来源:维基文库公开文本,核验2026-12-26。',link:'https://zh.wikisource.org/wiki/%E5%85%A8%E5%9B%BD%E5%A4%A7%E5%AD%A6%E8%8B%B1%E8%AF%AD%E5%9B%9B%E3%80%81%E5%85%AD%E7%BA%A7%E8%80%83%E8%AF%95%E5%A4%A7%E7%BA%B2',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T08:20:00.000Z'},
  {resource_id:'seed-lib-business-plan',title:'创业计划书框架:校园项目示例',cat:'模板',subject:'创业/商赛',desc:'问题方案市场财务风险六章计划书骨架。',link:'/resources/business-plan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-marketing-plan',title:'营销策划框架:虚拟品牌示例',cat:'模板',subject:'营销/策划',desc:'目标人群渠道预算复盘五步策划骨架。',link:'/resources/marketing-plan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-internship-report',title:'实习报告与实习总结模板',cat:'模板',subject:'实习/求职',desc:'岗位工作收获问题四段模板与量化写法。',link:'/resources/internship-report.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-lab-report',title:'实验报告模板与写法',cat:'模板',subject:'实验报告/工科',desc:'目的原理步骤数据误差分析六段模板。',link:'/resources/lab-report.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-accounting-basics',title:'会计基础入门框架',cat:'教程',subject:'会计/经管',desc:'借贷记账/科目/报表三块入门地图。',link:'/resources/accounting-basics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-teacher-cert',title:'教师资格证备考框架',cat:'指南',subject:'教资',desc:'综合素质/教育知识/学科三科复习顺序。',link:'/resources/teacher-cert.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-civil-service-exam',title:'考公行测备考框架',cat:'指南',subject:'考公/行测',desc:'言语/判断/数量/资料分析模块打法与时间分配。',link:'/resources/civil-service-exam.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-kaoyan-math',title:'考研数学复习框架',cat:'指南',subject:'考研/数学',desc:'基础/强化/冲刺三阶段与错题本用法。',link:'/resources/kaoyan-math.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-kaoyan-english',title:'考研英语阅读方法框架',cat:'教程',subject:'考研/英语',desc:'定位/同义替换/选项排除阅读打法与时间分配。',link:'/resources/kaoyan-english.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-english-listening',title:'英语听力训练法:精听与泛听',cat:'教程',subject:'英语/听力',desc:'每天30分钟精听步骤与错因记录表。',link:'/resources/english-listening.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-english-writing',title:'英语写作框架:四六级与考研通用',cat:'教程',subject:'英语/写作',desc:'观点/图表/书信三类作文骨架与自查表。',link:'/resources/english-writing.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-computer-network',title:'计算机网络考点提纲',cat:'笔记',subject:'计算机网络',desc:'分层模型/TCP与UDP/IP子网/应用层协议考点。',link:'/resources/computer-network.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-operating-system',title:'操作系统考点提纲',cat:'笔记',subject:'操作系统/计算机',desc:'进程线程/调度/死锁/内存/文件系统考点清单。',link:'/resources/operating-system.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-data-structure',title:'数据结构考点提纲',cat:'笔记',subject:'数据结构/计算机',desc:'线性表/树/图/查找排序考点与复杂度速记。',link:'/resources/data-structure.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-c-language',title:'C语言入门与期末复习路线',cat:'教程',subject:'C语言/编程',desc:'指针/数组/结构体/文件四块考点与练习顺序。',link:'/resources/c-language.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-circuit-analysis',title:'电路分析考点提纲',cat:'笔记',subject:'电路/电子',desc:'基尔霍夫/等效变换/正弦稳态/三相电路考点清单。',link:'/resources/circuit-analysis.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-college-physics',title:'大学物理考点提纲:力学与电磁学',cat:'笔记',subject:'大学物理',desc:'质点刚体/振动波动/静电场磁场考点与解题顺序。',link:'/resources/college-physics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-gaoshu-lower',title:'高数期末考点提纲:下册',cat:'笔记',subject:'高数/数学',desc:'多元微积分/重积分/级数/曲线曲面积分考点与题型清单。',link:'/resources/gaoshu-lower.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-26T21:55:00.000Z'},
  {resource_id:'seed-lib-spring-recruit-winter',title:'寒假春招与暑期实习准备表',cat:'指南',subject:'就业/春招',desc:'四阶段排期与寒假四件可验收产物。',link:'/resources/spring-recruit-winter.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T00:50:00.000Z'},
  {resource_id:'seed-lib-cet-after-exam',title:'四六级考后规划与查分清单',cat:'指南',subject:'英语/四六级',desc:'查分节点、按估分分流、四转六与刷分决策。',link:'/resources/cet-after-exam.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T00:50:00.000Z'},
  {resource_id:'seed-lib-kaoyan-408',title:'考研408计算机综合考点地图',cat:'笔记',subject:'考研/408',desc:'数据结构计组操作系统计网四科权重与复习顺序原创整理。原创整理,不搬版权真题。',link:'/resources/kaoyan-408.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-kaoyan-school-choose',title:'考研择校信息核查指南',cat:'指南',subject:'考研/择校',desc:'招生简章报录比复试线专业课大纲官方核查清单。原创整理,不搬版权真题。',link:'/resources/kaoyan-school-choose.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-cet6-reading',title:'六级阅读题型打法',cat:'教程',subject:'英语/六级',desc:'仔细阅读匹配选词填空时间分配原创方法。原创整理,不搬版权真题。',link:'/resources/cet6-reading.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-cet-translation',title:'四六级翻译句型框架',cat:'教程',subject:'英语/翻译',desc:'主干先行定语后置文化词处理原创框架。原创整理,不搬版权真题。',link:'/resources/cet-translation.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-gongkao-shenlun',title:'考公申论框架',cat:'指南',subject:'考公/申论',desc:'归纳概括对策公文大作文结构原创框架。原创整理,不搬版权真题。',link:'/resources/gongkao-shenlun.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-gongkao-interview',title:'考公面试结构化框架',cat:'指南',subject:'考公/面试',desc:'综合分析组织协调应急应变答题骨架。原创整理,不搬版权真题。',link:'/resources/gongkao-interview.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-jiaozhi-interview',title:'教资面试试讲框架',cat:'指南',subject:'教资/面试',desc:'导入新授巩固小结作业试讲骨架。原创整理,不搬版权真题。',link:'/resources/jiaozhi-interview.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-jiaozhi-subject',title:'教资学科知识复习地图',cat:'笔记',subject:'教资',desc:'按学段学科拆考点与真题使用法原创整理。原创整理,不搬版权真题。',link:'/resources/jiaozhi-subject.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-final-gaoshu',title:'高数期末真题使用法',cat:'指南',subject:'高数/期末',desc:'历年卷定位考点错题回炉模拟计时法。原创整理,不搬版权真题。',link:'/resources/final-gaoshu.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-final-english',title:'大学英语期末复习地图',cat:'笔记',subject:'英语/期末',desc:'听力阅读翻译写作按校内题型排复习。原创整理,不搬版权真题。',link:'/resources/final-english.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-final-politics',title:'思政期末考点整理法',cat:'笔记',subject:'政治/期末',desc:'按章节画框架背关键词答题分点法。原创整理,不搬版权真题。',link:'/resources/final-politics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-computer-408-final',title:'计算机专业课期末地图',cat:'笔记',subject:'计算机/期末',desc:'数据结构操作系统计网数据库期末考点。原创整理,不搬版权真题。',link:'/resources/computer-408-final.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-medical-anatomy',title:'医学解剖复习地图',cat:'笔记',subject:'医学/解剖',desc:'系统解剖按器官系统整理原创框架。原创整理,不搬版权真题。',link:'/resources/medical-anatomy.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-medical-physiology',title:'生理学生化复习地图',cat:'笔记',subject:'医学',desc:'生理生化病理药理四科联系整理法。原创整理,不搬版权真题。',link:'/resources/medical-physiology.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-law-civil',title:'法学民法考点地图',cat:'笔记',subject:'法学/民法',desc:'总则物权合同侵权框架原创整理。原创整理,不搬版权真题。',link:'/resources/law-civil.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-law-exam',title:'法考复习路线',cat:'指南',subject:'法学/法考',desc:'客观主观两阶段科目顺序与刷题法。原创整理,不搬版权真题。',link:'/resources/law-exam.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-school-info-985',title:'985高校信息核查指南',cat:'指南',subject:'学校信息',desc:'官网招生就业实验室信息官方核查清单。原创整理,不搬版权真题。',link:'/resources/school-info-985.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-school-info-211',title:'211与双一流学校信息指南',cat:'指南',subject:'学校信息',desc:'学科评估保研就业地域四维看校法。原创整理,不搬版权真题。',link:'/resources/school-info-211.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-school-transfer',title:'转专业与辅修信息指南',cat:'指南',subject:'学校/转专业',desc:'政策绩点门槛时间节点核查清单。原创整理,不搬版权真题。',link:'/resources/school-transfer.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-kaoyan-zhengzhi-choice',title:'考研政治选择题打法',cat:'教程',subject:'考研/政治',desc:'单选多选时政题排除法原创整理。原创整理,不搬版权真题。',link:'/resources/kaoyan-zhengzhi-choice.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-english-grammar',title:'大学英语语法速查框架',cat:'笔记',subject:'英语/语法',desc:'时态语态从句非谓语速查原创整理。原创整理,不搬版权真题。',link:'/resources/english-grammar.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-math-modeling',title:'数学建模竞赛资料地图',cat:'指南',subject:'竞赛/建模',desc:'模型算法论文写作备赛清单。原创整理,不搬版权真题。',link:'/resources/math-modeling.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-thesis-defense',title:'毕业论文答辩问题库框架',cat:'指南',subject:'论文/答辩',desc:'选题方法创新不足高频问题准备法。原创整理,不搬版权真题。',link:'/resources/thesis-defense.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-internship-apply',title:'实习投递信息整理表',cat:'模板',subject:'实习',desc:'公司岗位截止笔试面试进度表模板。原创整理,不搬版权真题。',link:'/resources/internship-apply.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T13:30:00.000Z'},
  {resource_id:'seed-lib-official-kaoyan-408-syllabus',title:'考研408官方大纲结构搬运索引',cat:'真题',subject:'考研/408',desc:'官方大纲结构分值来源索引,真题原文不搬只索引。',link:'/resources/official-kaoyan-408-syllabus.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-official-gongkao-syllabus',title:'国考公共科目官方大纲索引',cat:'真题',subject:'考公',desc:'国家公务员局大纲结构搬运索引。',link:'/resources/official-gongkao-syllabus.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-official-cet-syllabus',title:'四六级官方大纲与样题索引',cat:'真题',subject:'英语/四六级',desc:'中国教育考试网官方题型分值索引。',link:'/resources/official-cet-syllabus.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-official-jiaozhi-standard',title:'教师资格考试标准官方索引',cat:'指南',subject:'教资',desc:'教育部考试标准大纲官方渠道索引。',link:'/resources/official-jiaozhi-standard.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-official-computer-level',title:'计算机等级考试官方大纲索引',cat:'指南',subject:'计算机等级',desc:'NCRE大纲考试说明官方索引。',link:'/resources/official-computer-level.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-open-mit-ocw-index',title:'MIT开放课件CC授权索引',cat:'课件',subject:'开放课件',desc:'MIT OCW CC BY-NC-SA非商业索引不复制正文。',link:'/resources/open-mit-ocw-index.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-open-mooc-index',title:'中国大学MOOC开放课程索引',cat:'课件',subject:'开放课件',desc:'国家精品在线开放课程官方平台索引。',link:'/resources/open-mooc-index.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-open-uestc-courses',title:'电子科大开放课程清单索引',cat:'课件',subject:'学校/电子科大',desc:'90门精品在线课程向社会开放官方新闻索引。',link:'/resources/open-uestc-courses.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-school-tsinghua-pku-info',title:'清华北大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'两校官网招生院系实验室核查索引。',link:'/resources/school-tsinghua-pku-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-school-zju-sjtu-info',title:'浙大上交招生学科信息索引',cat:'指南',subject:'学校信息',desc:'两校官网信息核查索引。',link:'/resources/school-zju-sjtu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-subject-gaoshu-open',title:'高数开放课件与考点索引',cat:'课件',subject:'高数',desc:'开放课件加原创考点地图。',link:'/resources/subject-gaoshu-open.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-subject-linear-open',title:'线性代数开放课件索引',cat:'课件',subject:'线代',desc:'MIT线代与国内MOOC索引。',link:'/resources/subject-linear-open.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-subject-data-structure-open',title:'数据结构开放课件索引',cat:'课件',subject:'计算机',desc:'408数据结构开放资源索引。',link:'/resources/subject-data-structure-open.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-subject-medical-open',title:'医学基础开放资料索引',cat:'指南',subject:'医学',desc:'解剖生理生化官方大纲与开放课索引。',link:'/resources/subject-medical-open.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-subject-law-open',title:'法学公开法规资料索引',cat:'指南',subject:'法学',desc:'法律法规政府公开文本索引。',link:'/resources/subject-law-open.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-exam-calendar-official',title:'全国考试官方日历索引',cat:'指南',subject:'考试信息',desc:'考研四六级教资考公官方报名渠道索引。',link:'/resources/exam-calendar-official.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:40:00.000Z'},
  {resource_id:'seed-lib-school-hust-whu-info',title:'华科武大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'两校官网招生院系实验室核查索引。原创整理加官方索引,不搬版权真题。',link:'/resources/school-hust-whu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-school-xjtu-hit-info',title:'西交哈工大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'电气航天工科强校官网信息核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-xjtu-hit-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-school-scu-sysu-info',title:'川大中山招生学科信息索引',cat:'指南',subject:'学校信息',desc:'医学综合强校官网信息核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-scu-sysu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-school-fudan-nju-info',title:'复旦南大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'文理医基础学科官网信息核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-fudan-nju-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-database',title:'数据库系统考点地图',cat:'笔记',subject:'计算机/数据库',desc:'关系模型SQL范式事务索引考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-database.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-computer-organization',title:'计算机组成原理考点地图',cat:'笔记',subject:'计算机/408',desc:'数据表示运算存储指令流水线考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-computer-organization.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-digital-circuit',title:'数字电子技术考点地图',cat:'笔记',subject:'电子/数电',desc:'逻辑代数组合时序电路考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-digital-circuit.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-analog-circuit',title:'模拟电子技术考点地图',cat:'笔记',subject:'电子/模电',desc:'放大电路反馈运放考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-analog-circuit.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-material-mechanics',title:'材料力学考点地图',cat:'笔记',subject:'工科/力学',desc:'拉压弯扭组合变形考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-material-mechanics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-structural-mechanics',title:'结构力学考点地图',cat:'笔记',subject:'土木/力学',desc:'静定超静定影响线考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-structural-mechanics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-chemistry',title:'大学化学考点地图',cat:'笔记',subject:'化学',desc:'热力学动力学电化学考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-chemistry.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-biology',title:'普通生物学考点地图',cat:'笔记',subject:'生物',desc:'细胞遗传生态进化考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-biology.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-economics',title:'经济学原理考点地图',cat:'笔记',subject:'经管/经济学',desc:'微观宏观核心模型考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-economics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-management',title:'管理学原理考点地图',cat:'笔记',subject:'经管/管理',desc:'计划组织领导控制框架。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-management.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-psychology',title:'心理学考研考点地图',cat:'笔记',subject:'心理学',desc:'普通实验统计测量考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-psychology.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-education',title:'教育学考研考点地图',cat:'笔记',subject:'教育学',desc:'教育原理中外教育史考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-education.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-journalism',title:'新闻传播考研考点地图',cat:'笔记',subject:'新闻传播',desc:'传播理论新闻实务考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-journalism.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-tem8',title:'英语专四专八备考地图',cat:'指南',subject:'英语/专四专八',desc:'听力阅读写作翻译题型打法。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-tem8.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-japanese',title:'日语能力考备考地图',cat:'指南',subject:'日语/JLPT',desc:'词汇语法阅读听力排期。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-japanese.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-management-exam',title:'考研管理类联考地图',cat:'指南',subject:'考研/管综',desc:'数学逻辑写作三科打法。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-management-exam.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-law-master',title:'法硕考研考点地图',cat:'笔记',subject:'法学/法硕',desc:'民法刑法宪法法理考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-law-master.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-medical-kaoyan',title:'医学考研西综地图',cat:'指南',subject:'医学/考研',desc:'生理生化病理内科外科排期。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-medical-kaoyan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-nursing',title:'护理考研考点地图',cat:'笔记',subject:'医学/护理',desc:'护理学基础内科外科考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-nursing.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-subject-pharmacy',title:'药学考研考点地图',cat:'笔记',subject:'医学/药学',desc:'药理药剂药物化学考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-pharmacy.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T21:55:00.000Z'},
  {resource_id:'seed-lib-school-tongji-seu-info',title:'同济东南招生学科信息索引',cat:'指南',subject:'学校信息',desc:'建筑土木交通强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-tongji-seu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-buaa-bit-info',title:'北航北理工招生学科信息索引',cat:'指南',subject:'学校信息',desc:'航空兵器信息强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-buaa-bit-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-nankai-tju-info',title:'南开天大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'综合工科强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-nankai-tju-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-xmu-sdu-info',title:'厦大山大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'综合强校官网招生核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-xmu-sdu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-jlu-dlut-info',title:'吉大重大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'综合工科强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-jlu-dlut-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-csu-hnu-info',title:'中南湖大招生学科信息索引',cat:'指南',subject:'学校信息',desc:'医学工科强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-csu-hnu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-ecnu-scu-info',title:'华东师大华南理工信息索引',cat:'指南',subject:'学校信息',desc:'师范工科强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-ecnu-scu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-school-uestc-xidian-info',title:'电子科大西电信息索引',cat:'指南',subject:'学校信息',desc:'电子信息强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-uestc-xidian-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-gaokao-info',title:'高考报名志愿官方信息索引',cat:'指南',subject:'考试/高考',desc:'教育考试院报名志愿节点索引。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-gaokao-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-zhongkao-info',title:'中考报名升学官方信息索引',cat:'指南',subject:'考试/中考',desc:'各地教育局报名节点索引。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-zhongkao-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-civil-province',title:'省考行测申论备考地图',cat:'指南',subject:'考公/省考',desc:'各省公告大纲真题方向。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-civil-province.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-public-institution',title:'事业单位联考备考地图',cat:'指南',subject:'考编/事业单位',desc:'职测综应题型打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-public-institution.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-teacher-recruit',title:'教师招聘笔试备考地图',cat:'指南',subject:'考编/教师',desc:'教综学科面试打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-teacher-recruit.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-cpa',title:'注册会计师CPA备考地图',cat:'指南',subject:'财会/CPA',desc:'六科排期真题方向。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-cpa.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-accounting-junior',title:'初级会计备考地图',cat:'指南',subject:'财会/初会',desc:'实务经济法考点。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-accounting-junior.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-constructor',title:'一级建造师备考地图',cat:'指南',subject:'建筑/一建',desc:'法规管理实务考点。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-constructor.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-doctor-license',title:'执业医师资格备考地图',cat:'指南',subject:'医学/执医',desc:'笔试技能考点排期。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-doctor-license.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-nurse-license',title:'护士执业资格备考地图',cat:'指南',subject:'医学/护考',desc:'专业实务实践能力考点。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-nurse-license.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-ielts',title:'雅思备考地图',cat:'指南',subject:'英语/雅思',desc:'听读说写题型打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-ielts.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-exam-toefl',title:'托福备考地图',cat:'指南',subject:'英语/托福',desc:'听读说写排期。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-toefl.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-linear-algebra',title:'线性代数考点地图',cat:'笔记',subject:'数学/线代',desc:'行列式矩阵特征值考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-linear-algebra.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-probability',title:'概率论数理统计考点地图',cat:'笔记',subject:'数学/概率',desc:'分布估计检验考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-probability.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-discrete-math',title:'离散数学考点地图',cat:'笔记',subject:'计算机/离散',desc:'逻辑图论代数考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-discrete-math.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-operating-system',title:'操作系统考点地图',cat:'笔记',subject:'计算机/408',desc:'进程内存文件考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-operating-system.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-network',title:'计算机网络考点地图',cat:'笔记',subject:'计算机/408',desc:'分层协议考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-network.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-signal-system',title:'信号与系统考点地图',cat:'笔记',subject:'电子/信号',desc:'傅里叶拉普拉斯考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-signal-system.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-automatic-control',title:'自动控制原理考点地图',cat:'笔记',subject:'工科/控制',desc:'传递函数稳定性考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-automatic-control.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-thermodynamics',title:'工程热力学考点地图',cat:'笔记',subject:'工科/热力学',desc:'循环熵焓考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-thermodynamics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-fluid-mechanics',title:'流体力学考点地图',cat:'笔记',subject:'工科/流体',desc:'伯努利雷诺考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-fluid-mechanics.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-organic-chemistry',title:'有机化学考点地图',cat:'笔记',subject:'化学/有机',desc:'官能团反应机理考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-organic-chemistry.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-biochemistry',title:'生物化学考点地图',cat:'笔记',subject:'生物/生化',desc:'代谢分子生物考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-biochemistry.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-subject-finance',title:'金融学考研考点地图',cat:'笔记',subject:'经管/金融',desc:'货币银行国际金融考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-finance.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T22:20:00.000Z'},
  {resource_id:'seed-lib-kaoyan-2028-year-plan',title:'2028考研全年规划地图:大三寒假起步',cat:'指南',subject:'考研/规划',desc:'寒假到初试四阶段排期、择校核查与报名节点。原创整理,来源与日期见正文。',link:'/resources/kaoyan-2028-year-plan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T08:50:00.000Z'},
  {resource_id:'seed-lib-winter-break-study-plan',title:'寒假学习与补考复习计划表',cat:'模板',subject:'寒假/复习',desc:'四周寒假排表:补考优先、技能一项、开学衔接。原创整理,来源与日期见正文。',link:'/resources/winter-break-study-plan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T08:50:00.000Z'},
  {resource_id:'seed-lib-ai-study-compliant',title:'大学生AI学习工具合规使用指南',cat:'教程',subject:'AI/学习',desc:'能用与不能用的边界、披露写法与核查流程。原创整理,来源与日期见正文。',link:'/resources/ai-study-compliant.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T08:50:00.000Z'},
  {resource_id:'seed-lib-school-lzu-zzu-info',title:'兰州大学郑州大学招生学科信息索引',cat:'指南',subject:'学校信息',desc:'西北综合强校与河南龙头高校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-lzu-zzu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-school-ouc-nwafu-info',title:'中国海洋大学西北农林科技大学信息索引',cat:'指南',subject:'学校信息',desc:'海洋特色与农林特色双一流高校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-ouc-nwafu-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-school-muc-nudt-info',title:'中央民族大学国防科技大学信息索引',cat:'指南',subject:'学校信息',desc:'民族院校与军校招生政策差异核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-muc-nudt-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-school-ynu-xju-info',title:'云南大学新疆大学招生学科信息索引',cat:'指南',subject:'学校信息',desc:'西部双一流高校学科与区位信息核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-ynu-xju-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-school-swupl-cufe-info',title:'西南政法中央财经招生学科信息索引',cat:'指南',subject:'学校信息',desc:'政法与财经专门院校报考信息核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-swupl-cufe-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-school-bnu-ruc-info',title:'北京师范大学中国人民大学信息索引',cat:'指南',subject:'学校信息',desc:'师范龙头与人文社科强校官网核查。原创整理加官方索引,不搬版权真题。',link:'/resources/school-bnu-ruc-info.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-putonghua',title:'普通话水平测试备考地图',cat:'指南',subject:'考试/普通话',desc:'朗读命题说话与等级要求打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-putonghua.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-computer-level2',title:'计算机二级备考地图:办公与Python',cat:'指南',subject:'考试/计算机二级',desc:'选择题操作题与官方大纲打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-computer-level2.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-bank-recruit',title:'银行秋招春招备考地图',cat:'指南',subject:'就业/银行',desc:'网申笔试面试全流程打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-bank-recruit.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-state-grid',title:'国家电网招聘备考地图',cat:'指南',subject:'就业/电网',desc:'电工类与非电工类笔试面试打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-state-grid.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-railway-recruit',title:'铁路局招聘备考地图',cat:'指南',subject:'就业/铁路',desc:'校招社招岗位与体检要求核查。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-railway-recruit.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-civil-police',title:'公安招警联考备考地图',cat:'指南',subject:'考公/招警',desc:'行测申论公安专业与体测打法。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-civil-police.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-compiler',title:'编译原理考点地图',cat:'笔记',subject:'计算机/编译',desc:'词法语法语义与代码生成考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-compiler.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-software-engineering',title:'软件工程考点地图',cat:'笔记',subject:'计算机/软工',desc:'需求设计测试与项目管理考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-software-engineering.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-machine-learning',title:'机器学习基础考点地图',cat:'笔记',subject:'计算机/机器学习',desc:'监督学习评估与模型选择考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-machine-learning.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-artificial-intelligence',title:'人工智能导论考点地图',cat:'笔记',subject:'计算机/AI',desc:'搜索推理知识表示与智能体考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-artificial-intelligence.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-communication-principle',title:'通信原理考点地图',cat:'笔记',subject:'电子/通信',desc:'调制编码信道与同步考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-communication-principle.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-power-system',title:'电力系统分析考点地图',cat:'笔记',subject:'电气/电力系统',desc:'潮流短路稳定三大计算考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-power-system.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-chemical-principle',title:'化工原理考点地图',cat:'笔记',subject:'化工/原理',desc:'流体传热传质分离单元操作考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-chemical-principle.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-subject-accounting-intermediate',title:'中级财务会计考点地图',cat:'笔记',subject:'经管/会计',desc:'资产负债权益收入费用考点。原创整理加官方索引,不搬版权真题。',link:'/resources/subject-accounting-intermediate.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-template-course-design',title:'课程设计报告模板与写法',cat:'模板',subject:'课程设计/报告',desc:'需求设计实现测试总结结构模板。原创整理加官方索引,不搬版权真题。',link:'/resources/template-course-design.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-template-opening-report',title:'开题报告模板与写法',cat:'模板',subject:'论文/开题',desc:'选题背景文献综述方案进度模板。原创整理加官方索引,不搬版权真题。',link:'/resources/template-opening-report.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-tutorial-latex-thesis',title:'LaTeX论文排版入门教程',cat:'教程',subject:'论文/排版',desc:'模板编译参考文献与图表公式教程。原创整理加官方索引,不搬版权真题。',link:'/resources/tutorial-latex-thesis.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-tutorial-git-github',title:'Git与GitHub协作入门教程',cat:'教程',subject:'编程/Git',desc:'仓库分支提交合并与冲突处理教程。原创整理加官方索引,不搬版权真题。',link:'/resources/tutorial-git-github.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-28T12:30:00.000Z'},
  {resource_id:'seed-lib-exam-jiaoshi-2027-spring',title:'2027上半年教资笔试报名与备考地图',cat:'指南',subject:'教资/报名',desc:'1月报名3月笔试,各省窗口不同先查公告。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-jiaoshi-2027-spring.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-29T08:50:00.000Z'},
  {resource_id:'seed-lib-guide-grassroots-projects',title:'选调生三支一扶西部计划特岗对比地图',cat:'指南',subject:'就业/基层项目',desc:'四条基层路线的身份、期限与期满去向对比。原创整理加官方索引,不搬版权真题。',link:'/resources/guide-grassroots-projects.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-29T08:50:00.000Z'},
  {resource_id:'seed-lib-tutorial-literature-search',title:'毕业论文文献检索与引用核查教程',cat:'教程',subject:'论文/文献',desc:'检索式、文献管理与参考文献逐条核查。原创整理加官方索引,不搬版权真题。',link:'/resources/tutorial-literature-search.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-29T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-shengkao-2027-spring',title:'2027春季省考联考报名与选岗地图',cat:'指南',subject:'考公/省考',desc:'联考省份1至2月报名、3月中旬笔试,先分清批次再选岗。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-shengkao-2027-spring.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-30T08:50:00.000Z'},
  {resource_id:'seed-lib-open-smartedu-higher',title:'国家高等教育智慧教育平台开放课程索引',cat:'课件',subject:'开放课程/智慧教育',desc:'教育部平台免费课程,按学科专业与学校检索。原创整理加官方索引,不搬版权真题。',link:'/resources/open-smartedu-higher.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-30T08:50:00.000Z'},
  {resource_id:'seed-lib-guide-student-ticket-winter',title:'寒假返乡学生票与留校办事清单',cat:'指南',subject:'校园生活/返乡',desc:'学生票资质核验、优惠区间与留校手续一次办清。原创整理加官方索引,不搬版权真题。',link:'/resources/guide-student-ticket-winter.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-30T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-guokao-2027-tiaoji',title:'2027国考出分后调剂递补补录地图',cat:'指南',subject:'考公/国考',desc:'1月出分后三条路:调剂、递补、补充录用,条件与窗口一次看清。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-guokao-2027-tiaoji.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-31T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-kaoyan-2027-score',title:'2027考研1月底出分与复试调剂倒排',cat:'指南',subject:'考研/复试',desc:'出分提前到1月底前,复试调剂与春招三线倒排不空等。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-kaoyan-2027-score.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-31T08:50:00.000Z'},
  {resource_id:'seed-lib-guide-grad-2027-timeline',title:'2027届毕业生升学就业全年节点表',cat:'指南',subject:'就业/升学',desc:'1299万毕业生,升学招录整体前移,节点表对着排不撞车。原创整理加官方索引,不搬版权真题。',link:'/resources/guide-grad-2027-timeline.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-31T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-ncre-2027-march',title:'2027年3月计算机等级考试分省报名窗口地图',cat:'指南',subject:'考证/计算机',desc:'3月27至29日开考,各省报名窗口分三批,先查本省再抢考位。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-ncre-2027-march.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-01T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-jiaoshi-2027-province',title:'2027上半年教资笔试分省两批报名对照',cat:'指南',subject:'考证/教师资格',desc:'笔试3月6日全国统一,报名分1月8日与1月15日两批,看清本省别错过。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-jiaoshi-2027-province.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-01T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-cet-2027-spring',title:'2027上半年四六级报名与资格核查表',cat:'指南',subject:'英语/四六级',desc:'官方日期未公布,按往年节奏3月报名6月中旬笔试,先核资格再等本校通知。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-cet-2027-spring.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-01T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-accounting-2027-jan',title:'2027初级高级会计1月报名与信息采集地图',cat:'指南',subject:'考证/会计',desc:'1月5日开报、27日12时截止报名18时截止缴费,信息采集各省截止不一先办。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-accounting-2027-jan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-02T08:50:00.000Z'},
  {resource_id:'seed-lib-exam-zikao-2027-april',title:'2027年4月自考分省报名窗口对照',cat:'指南',subject:'学历/自学考试',desc:'4月10日至11日全国统考,报名各省差一个多月:江西浙江1月、广东2月下旬。原创整理加官方索引,不搬版权真题。',link:'/resources/exam-zikao-2027-april.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-02T08:50:00.000Z'},
  {resource_id:'seed-lib-guide-shiye-2027-jan',title:'2027年1月事业单位公开招聘报名地图',cat:'指南',subject:'就业/事业单位',desc:'1月多地卫健教育系统集中开报,窗口多在1月4日至8日,笔试1月23日一批。原创整理加官方索引,不搬版权真题。',link:'/resources/guide-shiye-2027-jan.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2027-01-02T08:50:00.000Z'},
  {resource_id:'seed-lib-kaoyan-fushi',title:'考研初试后复试准备清单',cat:'指南',subject:'考研/复试',desc:'估分分流、材料清单、自我介绍与调剂两手准备。',link:'/resources/kaoyan-fushi.md',cost:0,nickname:'宝库官方',school:'宝库',downloads:0,liked_by:[],seed:true,createdAt:'2026-12-27T00:50:00.000Z'},
];

/* ---- 官方种子帖: 新论坛先有内容可看可回,全部标注宝库官方,不冒充学校与学生 ---- */
const POST_SEED = [
  {post_id:'seed-ambassador',category:'活动',pinned:true,essence:true,tags:['校园大使','荣誉招募'],
   title:'招募校园大使:帮助同学,点亮校内论坛',
   text:'宝库招募每所学校的校园大使。\n\n大使做什么:邀请同校同学认证入驻、发校内帖、补资料、答疑、组织活动。\n\n大使荣誉:专属徽章、勋章与邀请链接;邀请同学、补资料、答疑都能攒积分(100分抵1元,下单直接减),积分明细在个人中心可查。\n\n规则说清:自邀、刷号、同设备多账号不计积分;积分在被邀同学认证并活跃后发放。\n\n申请:完成学生/教师认证后,在论坛大使专区提交理由与社团班级资源,人工审核。',
   createdAt:'2026-12-26T08:00:00.000Z'},
  {post_id:'seed-free-week',category:'活动',pinned:true,essence:true,tags:['新人免费','邀请好友'],
   title:'新用户免费一星期,邀请好友再续7天',
   text:'活动启动:新用户完成学校认证,自动免费使用7天——资料库里要积分解锁的资料,这7天全部免费下;另外送5元新人券,下单报价时填券码抵扣(30天内有效,每单限一张,抵扣不超过订单20%,应付最低1元,超额不找零不退分)。\n\n邀请好友一起:在「我的」里复制邀请链接或邀请码发给同学,对方认证后填你的邀请码——你免费期再+7天、+20积分,对方+10积分,同校双方再各+10分,邀满3/5/10人还有阶梯奖励。邀得越多,免费期越长。\n\n免费期剩几天、到哪天,在「我的」积分卡里能看到。先认证,把免费周领了再说。',
   createdAt:'2026-12-26T06:50:00.000Z'},
  {post_id:'seed-welcome',category:'交流',pinned:true,essence:true,tags:['新人必看','版规'],
   title:'欢迎来到宝库论坛｜先看这一帖再发帖',
   text:'这里是各学校同学交流的地方:大论坛全校可见,校内只看同校与同校园网。\n\n发帖前先完成学校认证,帖子会挂上你的学校名,别人一看就知道你是哪所学校的。\n\n几条规矩:①不冒充学校和他人 ②二手、拼单写清价格和地点,校内面交优先 ③求助帖说清科目和卡在哪一步,回复更快 ④树洞可以匿名,但后台可溯源,别发违规内容 ⑤广告、刷单类直接隐藏。\n\n先在下面回一句:你是哪所学校的,最想在这里找什么?',
   createdAt:'2026-12-26T06:00:00.000Z'},
  {post_id:'seed-verify',category:'求助',pinned:true,essence:true,tags:['学校认证','新手'],
   title:'学校认证怎么过?三种办法一次说清',
   text:'随便填学校名是发不了帖的,必须证明你真是这个学校的。\n\n办法一:在校园网里打开认证页,系统识别到学校后一键确认。\n办法二:填校园邮箱(.edu.cn 等结尾)收验证码,学校名按邮箱域名自动填,不用自己写。\n办法三:没有校园邮箱、没连校园网也不卡死——填学校全称和学号,再传一张凭证图(学生证/校园卡/录取通知书/在读证明/学籍或教务截图任一,身份证号和人脸可打码)提交人工审核,审核中只能浏览,通过后自动挂校名、全开并领免费周,凭证图审核后自动删除只留哈希。\n\n认证只做一次,之后发帖、建群、私聊、分享资料都能用。卡在哪一步,回帖说清,我们帮你看。',
   createdAt:'2026-12-26T05:50:00.000Z'},
  {post_id:'seed-points',category:'活动',pinned:false,essence:false,tags:['签到','积分','邀请'],
   title:'签到攒积分,100分抵1元,邀请同校翻倍',
   text:'每天签到+2分,发帖+5分,回复+2分,分享资料+10分,学完一课+3分,回复被采纳最佳+15分。\n\n100积分抵1元,可以兑换1/3/5/10元券,下单报价时填券码直接减价。每单限用一张积分券，抵扣不超过订单金额20%（向下取整到元），应付最低1元；券面额超过上限只抵上限，多余面额不找零不退分，建议选合适面额。\n\n在「我的」里复制邀请链接发给同学:对方认证后你+20分、对方+10分,同校双方再各+10分,邀满3/5/10人还有阶梯奖励。先邀同班同学,校内版块马上热闹起来。',
   createdAt:'2026-12-26T05:40:00.000Z'},
  {post_id:'seed-library',category:'学习',pinned:false,essence:false,tags:['资料库','学习库'],
   title:'资料库和学习库开了:先领免费的,再分享你的',
   text:'资料库里已经放了官方样例合集、下单流程、服务清单,都是免费的。\n\n你也可以分享自己的笔记、真题、模板、课件:分享+10分,被下载一次再+2分,还可以设积分解锁,别人用积分换你的资料。\n\n学习库每天一课,简历、PPT、论文、Excel、CAD、PCB 都有,学完一课+3分。\n\n你最缺哪一科的资料?回帖写科目和年级,缺的我们优先补。',
   createdAt:'2026-12-26T05:30:00.000Z'},
  {post_id:'seed-ask',category:'课程',pinned:false,essence:false,tags:['提问','互助'],
   title:'课程求助这样问,回复快一倍',
   text:'标题写清:科目+具体问题。例:高数定积分换元这一步为什么变号?\n\n正文三件事:①题目或截图描述 ②你算到哪一步 ③卡住的是概念还是计算。\n\n只写「这题怎么做」很难有人回;把你的过程贴出来,别人一眼能指出错在哪。\n\n解决后记得采纳最佳回复,答题的同学+15分,下次更愿意帮你。',
   createdAt:'2026-12-26T05:20:00.000Z'},
  {post_id:'seed-kaoyan',category:'考研保研',pinned:false,essence:false,tags:['考研','保研'],
   title:'考研保研经验帖征集:你的学校和专业',
   text:'这个版块留给考研、保研、考公考编的同学。\n\n欢迎分享:目标院校专业、复习时间表、用过的资料、踩过的坑。只写真实经历,不卖课不引流。\n\n还没上岸的也可以提问:择校、跨考、复试准备,说清本科学校和目标,学长学姐更好对症回答。\n\n先回帖报到:本科学校+目标专业+当前进度。',
   createdAt:'2026-12-26T05:10:00.000Z'},
  {post_id:'seed-job',category:'就业实习',pinned:false,essence:false,tags:['实习','简历','就业'],
   title:'实习就业互通:简历先过这一关',
   text:'投实习前先自查简历:一页纸、经历写结果不写流水账、技能和岗位要求对得上。资料库和学习库里有简历样例可以对照。\n\n这个版块可以发:实习信息互通(写清公司、岗位、地点、截止时间)、面试复盘、内推求助。\n\n提醒:收费内推、押金培训一律别信,遇到先举报。\n\n你现在找什么方向的实习?回帖说说。',
   createdAt:'2026-12-26T05:00:00.000Z'},
  {post_id:'seed-secondhand',category:'二手',pinned:false,essence:false,tags:['二手','闲置'],
   title:'二手市集规矩:标价、面交、卖出标已售',
   text:'发二手帖请写清:物品、成色、价格、交易地点。发帖时填价格,帖子上会直接显示。\n\n交易优先校内面交,当面验货再付款;不要先转账给陌生人,不要点对方发的付款链接。\n\n卖出后点帖子状态标「已售」,免得同学白问。教材、自行车、显示器、宿舍小电器都可以出。\n\n周二二手市集日,闲置集中上架更容易卖。',
   createdAt:'2026-12-26T04:50:00.000Z'},
  {post_id:'seed-lost',category:'失物招领',pinned:false,essence:false,tags:['失物','招领'],
   title:'丢东西了先发这里:时间、地点、特征',
   text:'失物帖这样写:①什么东西 ②大概什么时候丢的 ③最后出现地点 ④明显特征。\n\n捡到东西的同学发招领帖,写清捡到时间和地点,贵重物品建议交学校失物招领处并在这里同步。\n\n找到后把帖子标「已结案」。\n\n证件类不要晒完整号码,打码后再发。',
   createdAt:'2026-12-26T04:40:00.000Z'},
  {post_id:'seed-carpool',category:'拼车拼单',pinned:false,essence:false,tags:['拼车','拼单'],
   title:'拼车拼单:写清时间路线,安全第一',
   text:'拼车帖写清:出发地、目的地、时间、还差几人、人均多少。拼单写清:买什么、截止时间、取货地点。\n\n优先同校同学,出发前在群里同步行程;价格提前说清,不要上车再加价。\n\n周五拼车拼单日,周末出行和团购集中发在这里。\n\n拼满后标「已结案」。',
   createdAt:'2026-12-26T04:30:00.000Z'},
  {post_id:'seed-treehole',category:'树洞',pinned:false,essence:false,tags:['树洞','匿名'],
   title:'树洞开了:可以匿名说,但请友善',
   text:'有些话不想挂名字说,就发树洞:发帖时勾匿名,前台只显示「匿名同学」,学校徽章保留。\n\n考试焦虑、宿舍矛盾、想家了,都可以说。回复请友善,不扒身份,不截图外传。\n\n匿名不等于免责:后台可溯源,违规内容照样处理。\n\n周三树洞夜话,今晚你想说点什么?',
   createdAt:'2026-12-26T04:20:00.000Z'},
  {post_id:'seed-club',category:'社团',pinned:false,essence:false,tags:['社团','活动'],
   title:'社团招新和活动预告发这里',
   text:'社团招新请写清:社团名、学校、招新时间地点、联系方式(站内私聊优先)。\n\n活动预告写清时间、地点、是否需要报名。活动结束后欢迎发照片和复盘,给下一届留资料。\n\n周六社团活动日,各校社团集中亮相。\n\n你参加了什么社团?回帖安利一下。',
   createdAt:'2026-12-26T04:10:00.000Z'},
].map(x => Object.assign({ review_id:x.post_id, order_id:x.post_id, type:'forum_post', scope:'all',
  nickname:'宝库官方', school:'宝库官方', author_id:null, verified:true, anonymous:false,
  views:0, liked_by:[], post_status:'open', price:null, rating:0, approved:true, status:'open', seed:true }, x));
function seedPost(pid) { const x = POST_SEED.find(p => p.post_id === pid); return x ? JSON.parse(JSON.stringify(x)) : null; }
function seedLikes(rows, pid) { return rows.filter(r => r.type === 'forum_seed_like' && r.post_id === pid && r.approved).map(r => r.author_id); }

/* ---- 新用户免费一星期 + 邀请好友活动 ----
   新用户学校认证通过自动开通7天: 资料库积分资料免费解锁 + 5元新人券(30天有效,报价直接减)。
   邀请好友认证入驻: 邀请人免费期再+7天(过期则从今天起算,累计上限90天),双方积分照旧。 */
const TRIAL_DAYS = 7, TRIAL_COUPON_YUAN = 5, TRIAL_CAP_DAYS = 90;
function trialActive(idn) { return Boolean(idn && idn.trial_until && Date.parse(idn.trial_until) > Date.now()); }
function trialInfo(idn) {
  const until = idn && idn.trial_until ? idn.trial_until : null;
  const left = until ? Math.max(0, Math.ceil((Date.parse(until) - Date.now()) / 86400000)) : 0;
  return { active: trialActive(idn), trial_until: until, days_left: left,
    started_at: (idn && idn.trial_started_at) || null,
    coupon_yuan: TRIAL_COUPON_YUAN, coupon_code: (idn && idn.trial_coupon_code) || null,
    rule: '新用户认证通过免费使用7天:资料库积分资料免费解锁,另送5元新人券;邀请好友入驻,你的免费期再+7天' };
}
function grantTrialDays(idn, days) {
  const t = Date.now();
  const base = idn.trial_until && Date.parse(idn.trial_until) > t ? Date.parse(idn.trial_until) : t;
  const cap = t + TRIAL_CAP_DAYS * 86400000;
  idn.trial_until = new Date(Math.min(base + days * 86400000, cap)).toISOString();
  if (!idn.trial_started_at) idn.trial_started_at = now();
  idn.trial_extensions = (idn.trial_extensions || 0) + 1;
  return idn.trial_until;
}
function grantWelcomeCoupon(idn) {
  if (idn.trial_coupon_code) return null;
  const code = 'BK-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  idn.coupons = idn.coupons || [];
  const coupon = { code, yuan: TRIAL_COUPON_YUAN, used: false, createdAt: now(),
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), source: 'new_user_free_week' };
  idn.coupons.push(coupon); idn.trial_coupon_code = code;
  return coupon;
}
async function ensureTrial(idn) {
  if (!idn || idn.status !== 'approved' || idn.trial_granted) return false;
  if (typeof identityPerm === 'function' && !identityPerm(idn, 'freeWeek')) return false;
  grantTrialDays(idn, TRIAL_DAYS); grantWelcomeCoupon(idn);
  idn.trial_granted = true;
  await saveReview(idn);
  return true;
}

function forumWallet(rows, idn) {
  const lv = forumLevel(rows, idn.verify_id);
  const spent = idn.points_spent || 0;
  return { points: lv.points, spent, balance: Math.max(0, lv.points - spent), level: lv,
    coupons: (idn.coupons || []).slice(-20).reverse(), trial: trialInfo(idn),
    rule: '100积分抵1元,兑换1/3/5/10元券,每单限用一张,抵扣不超过订单金额20%(向下取整到元),应付最低1元;券面额超过上限只抵上限,多余面额不找零不退分,建议选合适面额;报价时填券码直接减,有效期30天' };
}
function forumBadges(rows, idn) {
  const mine = rows.filter(r => r.author_id === idn.verify_id);
  const posts = mine.filter(r => r.type === 'forum_post').length;
  const replies = mine.filter(r => r.type === 'forum_reply').length;
  const resources = mine.filter(r => r.type === 'forum_resource' && r.approved).length;
  const checkins = (idn.checkins || []).length;
  const learn = (idn.learn_done || []).length;
  const lv = forumLevel(rows, idn.verify_id);
  const best = mine.some(r => r.type === 'forum_reply' && rows.some(p => p.type === 'forum_post' && p.best_reply_id === r.review_id));
  const defs = [
    ['first-post','🌱','初来乍到','发第1帖',posts>=1],['posts10','✍️','笔耕不辍','发10帖',posts>=10],
    ['reply10','💬','热心吧友','回复10次',replies>=10],['best','🏆','最佳答案','回复被采纳',best],
    ['checkin7','📅','坚持一周','签到7天',checkins>=7],['checkin30','🔥','月度全勤','签到30天',checkins>=30],
    ['resource1','📦','资料分享者','分享1份资料',resources>=1],['resource5','🗂️','资料达人','分享5份资料',resources>=5],
    ['learn5','🎓','学习之星','学完5课',learn>=5],['points100','⭐','百分俱乐部','积分满100',lv.points>=100],
    ['points500','👑','传奇之路','积分满500',lv.points>=500],['invite3','🤝','邀请达人','邀3位同学入驻',(idn.invite_count||0)>=3],
    ['essence1','💎','精华作者','帖子被加精华',mine.some(r=>r.essence)],['likes20','❤️','人气之星','累计被赞20次',mine.reduce((a,r)=>a+(r.liked_by||[]).length,0)>=20],
    ['level5','🏅','达人之路','升到Lv5',lv.level>=5],['invite10','🌟','邀请王者','邀10位同学入驻',(idn.invite_count||0)>=10],
  ];
  const badgeProgress = { 'first-post':[posts,1], posts10:[posts,10], reply10:[replies,10], checkin7:[checkins,7], checkin30:[checkins,30], resource1:[resources,1], resource5:[resources,5], learn5:[learn,5], points100:[lv.points,100], points500:[lv.points,500], invite3:[idn.invite_count||0,3], invite10:[idn.invite_count||0,10], level5:[lv.level,5], likes20:[mine.reduce((a,r)=>a+(r.liked_by||[]).length,0),20] };
  return defs.map(d => { const pr = badgeProgress[d[0]]; return { id:d[0], icon:d[1], name:d[2], desc:d[3], got:Boolean(d[4]), current: pr ? Math.min(pr[0], pr[1]) : (d[4] ? 1 : 0), target: pr ? pr[1] : 1 }; });
}
function resourcePublic(r, idn) {
  const unlocked = !r.cost || freeWeekActive() || (idn && (r.author_id === idn.verify_id || (idn.resource_unlocks || []).includes(r.resource_id) || trialActive(idn)));
  return { resource_id:r.resource_id, title:r.title, cat:r.cat, subject:r.subject, desc:r.desc,
    cost:r.cost||0, nickname:r.nickname, school:r.school, downloads:r.downloads||0,
    likes:(r.liked_by||[]).length, liked:Boolean(idn && (r.liked_by||[]).includes(idn.verify_id)),
    unlocked:Boolean(unlocked), trial_free:Boolean(r.cost && (trialActive(idn) || freeWeekActive())), link: unlocked ? (String(r.link||'').startsWith('/resources/') ? 'https://baoku-order-api.eurobase.dev/api/forum/resource-file/'+String(r.link).slice(11) : r.link) : null, seed:Boolean(r.seed), createdAt:r.createdAt };
}


const SCHOOL_PROFILES=[
 {school:'清华大学',city:'北京',intro:'理工与综合实力顶尖，工科、计算机、经管强。',study:'图书馆与自习氛围浓，课程节奏快，适合自驱型。',food:'校内食堂选择多，清芬园、紫荆园人气高。',play:'大礼堂、荷塘、清华园适合散步打卡。',tags:['工科','计算机','自习']},
 {school:'北京大学',city:'北京',intro:'文理医综合强校，学术自由氛围浓。',study:'图书馆藏书丰富，讲座多，跨学科选课空间大。',food:'学一、农园等食堂口碑好，周边中关村吃喝全。',play:'未名湖、博雅塔是标志景观。',tags:['文理','讲座','未名湖']},
 {school:'浙江大学',city:'杭州',intro:'综合型强校，工科、农学、医学、计算机突出。',study:'紫金港校区大，实验室与创新创业氛围好。',food:'食堂档口多，堕落街小吃丰富。',play:'西湖、灵隐、西溪湿地都在杭州生活圈。',tags:['综合','创业','杭州']},
 {school:'上海交通大学',city:'上海',intro:'工科与医学强，船舶、机械、电子信息突出。',study:'闵行校区大，科研与实习机会多。',food:'校内食堂多，闵行周边商圈逐步完善。',play:'徐汇校区老建筑值得看，上海实习娱乐便利。',tags:['工科','医学','实习']},
 {school:'复旦大学',city:'上海',intro:'文理医综合强，新闻、经济、医学有名。',study:'邯郸校区学术氛围好，讲座与社团活跃。',food:'旦苑等食堂人气高，五角场吃喝方便。',play:'光华楼、相辉堂，周边大学路适合逛。',tags:['文理','新闻','五角场']},
 {school:'南京大学',city:'南京',intro:'文理基础学科强，天文、物理、中文突出。',study:'仙林校区安静，适合沉下心读书科研。',food:'食堂性价比高，仙林商圈吃喝齐。',play:'鼓楼校区老建筑、玄武湖、夫子庙可逛。',tags:['基础学科','安静','南京']},
 {school:'华中科技大学',city:'武汉',intro:'工科与医学强，光电、机械、计算机突出。',study:'校园大、树多，工科实验条件好。',food:'食堂数量多，喻园、集贤楼等选择丰富。',play:'喻家山、东湖绿道适合运动散步。',tags:['工科','医学','食堂']},
 {school:'武汉大学',city:'武汉',intro:'综合强校，测绘、法学、新闻、水利有名。',study:'图书馆与老斋舍氛围好，跨学科资源多。',food:'校内食堂与街道口商圈吃喝方便。',play:'樱花季、东湖、珞珈山是招牌。',tags:['樱花','东湖','综合']},
 {school:'西安交通大学',city:'西安',intro:'工科强校，电气、机械、能动突出。',study:'兴庆校区历史感强，工科训练扎实。',food:'食堂面食丰富，西安小吃便宜量大。',play:'大雁塔、城墙、陕历博都在生活圈。',tags:['电气','面食','西安']},
 {school:'哈尔滨工业大学',city:'哈尔滨',intro:'航天与工科强校，机器人、航天、土木突出。',study:'规格严格功夫到家，工科训练强度高。',food:'食堂量大实惠，东北菜管饱。',play:'冰雪季特色强，中央大街、松花江可逛。',tags:['航天','工科','冰雪']},
 {school:'四川大学',city:'成都',intro:'综合强校，医学、口腔、水利、中文有名。',study:'望江校区底蕴厚，华西医学资源强。',food:'成都吃喝天花板，校内外小吃极多。',play:'锦里、宽窄巷子、熊猫基地适合周末。',tags:['医学','美食','成都']},
 {school:'中山大学',city:'广州',intro:'综合强校，医学、生命科学、经管突出。',study:'南校区红楼绿树，学术与社团活跃。',food:'广州早茶与食堂都强，大学城吃喝多。',play:'珠江边散步，广州塔、沙面可逛。',tags:['医学','早茶','广州']}
];
async function forumRows() {
  const rows = await listReviews(false);
  return rows.filter(r => r.type === 'forum_post' || r.type === 'forum_reply');
}
async function forumAllRows() {
  const rows = await listReviews(false);
  return rows.filter(r => String(r.type || '').startsWith('forum_'));
}
/* ---- 学校强审核：随便填学校名不能用 ----
   路径1 校园邮箱：必须是 .edu.cn/.edu/.ac.cn/.sch.cn 等教育域名邮箱，收验证码证明本人持有，
          验码通过自动认证，学校名锁定到认证记录，发帖时服务端强制用认证学校，改不了。
   路径2 学生证：填学校全称+学号（只存哈希和尾4位，不存明文），进人工审核队列，
          管理员在后台通过/驳回；通过前不能发帖、不能挂校名、不能进学校版块发帖。
   认证凭证：随机 token 只回传一次，服务端只存哈希；请求头 X-Forum-Token。 */
function validSchoolName(school) {
  return school.length >= 4 && school.length <= 60 &&
    /(大学|学院|中学|高中|初中|小学|学校|职校|技校|师范|医科|理工|外国语|University|College|School)/i.test(school);
}
const SCHOOL_ALIAS = {
  '清华':'清华大学','北大':'北京大学','浙大':'浙江大学','上交':'上海交通大学','交大':'上海交通大学',
  '复旦':'复旦大学','南大':'南京大学','华科':'华中科技大学','武大':'武汉大学','西交':'西安交通大学',
  '哈工大':'哈尔滨工业大学','川大':'四川大学','中大':'中山大学','人大':'中国人民大学','北师大':'北京师范大学',
  '北航':'北京航空航天大学','北理工':'北京理工大学','同济':'同济大学','华师大':'华东师范大学','东大':'东南大学',
  '中科大':'中国科学技术大学','华南理工':'华南理工大学','厦大':'厦门大学','山大':'山东大学','西工大':'西北工业大学',
  '吉大':'吉林大学','大连理工':'大连理工大学','重大':'重庆大学','电子科大':'电子科技大学','湖大':'湖南大学',
  '中南':'中南大学','天大':'天津大学','南开':'南开大学','兰大':'兰州大学','海大':'中国海洋大学','北邮':'北京邮电大学',
  '西南交大':'西南交通大学','河海':'河海大学','南师大':'南京师范大学','华中师大':'华中师范大学','陕师大':'陕西师范大学',
  '西电':'西安电子科技大学','深大':'深圳大学','南科大':'南方科技大学','西湖大学':'西湖大学'
};
function canonicalSchool(raw) {
  let v = String(raw || '').replace(/[\s　]+/g, '').replace(/（/g, '(').replace(/）/g, ')').trim();
  if (SCHOOL_ALIAS[v]) return SCHOOL_ALIAS[v];
  return v;
}
function isEduEmail(email) {
  return /^[^@\s]+@([a-z0-9-]+\.)*(edu\.cn|ac\.cn|sch\.cn|edu|edu\.[a-z]{2}|ac\.[a-z]{2})$/i.test(email);
}
function maskEmail(email) {
  const at = email.indexOf('@');
  return at > 0 ? email[0] + '***' + email.slice(at) : '***';
}

/* ---- 简便审核：系统先探，用户只补一步（全球对标 SheerID/UNiDAYS/GitHub Education）----
   信号分级：校园网 ASN/机构名(强) > 校园邮箱域名映射学校(强,验码) > 城市/PTR(弱,仅提示)
   强校园网且机构名能定到具体学校 -> 一键确认即通过；CERNET 等泛教育网 -> 只需校园邮箱验码，
   学校名由邮箱域名自动填；都不行 -> 学生证人工。IP 只存哈希与机构/城市，不回传完整 IP。 */
const EDU_DOMAIN_SCHOOL = {
  'tsinghua.edu.cn':'清华大学','pku.edu.cn':'北京大学','ruc.edu.cn':'中国人民大学','bnu.edu.cn':'北京师范大学',
  'buaa.edu.cn':'北京航空航天大学','bit.edu.cn':'北京理工大学','fudan.edu.cn':'复旦大学','sjtu.edu.cn':'上海交通大学',
  'tongji.edu.cn':'同济大学','ecnu.edu.cn':'华东师范大学','zju.edu.cn':'浙江大学','nju.edu.cn':'南京大学',
  'seu.edu.cn':'东南大学','ustc.edu.cn':'中国科学技术大学','whu.edu.cn':'武汉大学','hust.edu.cn':'华中科技大学',
  'sysu.edu.cn':'中山大学','scut.edu.cn':'华南理工大学','xmu.edu.cn':'厦门大学','sdu.edu.cn':'山东大学',
  'xjtu.edu.cn':'西安交通大学','nwpu.edu.cn':'西北工业大学','hit.edu.cn':'哈尔滨工业大学','jlu.edu.cn':'吉林大学',
  'dlut.edu.cn':'大连理工大学','neu.edu.cn':'东北大学','cqu.edu.cn':'重庆大学','uestc.edu.cn':'电子科技大学',
  'scu.edu.cn':'四川大学','hnu.edu.cn':'湖南大学','csu.edu.cn':'中南大学','tju.edu.cn':'天津大学','nankai.edu.cn':'南开大学',
  'lzu.edu.cn':'兰州大学','ouc.edu.cn':'中国海洋大学','cau.edu.cn':'中国农业大学','bupt.edu.cn':'北京邮电大学',
  'swjtu.edu.cn':'西南交通大学','hhu.edu.cn':'河海大学','njnu.edu.cn':'南京师范大学','ccnu.edu.cn':'华中师范大学',
  'snnu.edu.cn':'陕西师范大学','gxu.edu.cn':'广西大学','ynu.edu.cn':'云南大学','gzu.edu.cn':'贵州大学',
  'szu.edu.cn':'深圳大学','sustech.edu.cn':'南方科技大学','westlake.edu.cn':'西湖大学','nyu.edu':'New York University',
  'mit.edu':'Massachusetts Institute of Technology','stanford.edu':'Stanford University','harvard.edu':'Harvard University',
  'xidian.edu.cn':'西安电子科技大学','hfut.edu.cn':'合肥工业大学','ncu.edu.cn':'南昌大学','fzu.edu.cn':'福州大学',
  'jnu.edu.cn':'暨南大学','scnu.edu.cn':'华南师范大学','zzu.edu.cn':'郑州大学','tyut.edu.cn':'太原理工大学',
  'dlmu.edu.cn':'大连海事大学','kmust.edu.cn':'昆明理工大学','swu.edu.cn':'西南大学','njtech.edu.cn':'南京工业大学',
  'sufe.edu.cn':'上海财经大学','uibe.edu.cn':'对外经济贸易大学','cufe.edu.cn':'中央财经大学','cug.edu.cn':'中国地质大学',
  'ncepu.edu.cn':'华北电力大学','bjtu.edu.cn':'北京交通大学','ustb.edu.cn':'北京科技大学','cnu.edu.cn':'首都师范大学',
  'imu.edu.cn':'内蒙古大学','heu.edu.cn':'哈尔滨工程大学','nenu.edu.cn':'东北师范大学','sdnu.edu.cn':'山东师范大学',
  'ahnu.edu.cn':'安徽师范大学','hunnu.edu.cn':'湖南师范大学','gxnu.edu.cn':'广西师范大学','xju.edu.cn':'新疆大学',
  'shzu.edu.cn':'石河子大学','nxu.edu.cn':'宁夏大学','qhu.edu.cn':'青海大学','hainu.edu.cn':'海南大学',
  'ahu.edu.cn':'安徽大学','nanchang.edu.cn':'南昌航空大学','ecust.edu.cn':'华东理工大学','dhu.edu.cn':'东华大学',
  'shnu.edu.cn':'上海师范大学','usst.edu.cn':'上海理工大学','njust.edu.cn':'南京理工大学','nuaa.edu.cn':'南京航空航天大学',
  'cau.edu.cn':'中国农业大学','zuel.edu.cn':'中南财经政法大学','whut.edu.cn':'武汉理工大学','ccnu.edu.cn':'华中师范大学'
};
Object.assign(EDU_DOMAIN_SCHOOL, {
  'buaa.edu.cn':'北京航空航天大学','bit.edu.cn':'北京理工大学','ruc.edu.cn':'中国人民大学',
  'bnu.edu.cn':'北京师范大学','uestc.edu.cn':'电子科技大学','dlut.edu.cn':'大连理工大学',
  'neu.edu.cn':'东北大学','sdu.edu.cn':'山东大学','xmu.edu.cn':'厦门大学','scut.edu.cn':'华南理工大学',
  'cqu.edu.cn':'重庆大学','suda.edu.cn':'苏州大学','jiangnan.edu.cn':'江南大学','cumt.edu.cn':'中国矿业大学',
  'zjut.edu.cn':'浙江工业大学','wzu.edu.cn':'温州大学','hqu.edu.cn':'华侨大学','jxnu.edu.cn':'江西师范大学',
  'qdu.edu.cn':'青岛大学','wust.edu.cn':'武汉科技大学','xtu.edu.cn':'湘潭大学','gdufs.edu.cn':'广东外语外贸大学',
  'cqnu.edu.cn':'重庆师范大学','njau.edu.cn':'南京农业大学','nefu.edu.cn':'东北林业大学','ysu.edu.cn':'燕山大学',
  'henau.edu.cn':'河南农业大学','ahnu.edu.cn':'安徽师范大学','lnu.edu.cn':'辽宁大学','ccut.edu.cn':'长春工业大学',
  'hlju.edu.cn':'黑龙江大学','shmtu.edu.cn':'上海海事大学','ecnu.edu.cn':'华东师范大学','shisu.edu.cn':'上海外国语大学',
  'cpu.edu.cn':'中国药科大学','nuaa.edu.cn':'南京航空航天大学','njfu.edu.cn':'南京林业大学','jsu.edu.cn':'江苏大学',
  'yzu.edu.cn':'扬州大学','ntu.edu.cn':'南通大学','ujs.edu.cn':'江苏大学','hdu.edu.cn':'杭州电子科技大学',
  'zjnu.edu.cn':'浙江师范大学','nbu.edu.cn':'宁波大学','fjut.edu.cn':'福建理工大学','fjnu.edu.cn':'福建师范大学',
  'jxu.edu.cn':'嘉兴大学','sdust.edu.cn':'山东科技大学','sdnu.edu.cn':'山东师范大学','lcu.edu.cn':'聊城大学',
  'zzuli.edu.cn':'郑州轻工业大学','haust.edu.cn':'河南科技大学','hpu.edu.cn':'河南理工大学','whpu.edu.cn':'武汉轻工大学',
  'hubu.edu.cn':'湖北大学','ctgu.edu.cn':'三峡大学','yangtzeu.edu.cn':'长江大学','hunnu.edu.cn':'湖南师范大学',
  'csust.edu.cn':'长沙理工大学','gzu.edu.cn':'广州大学','gdut.edu.cn':'广东工业大学','stu.edu.cn':'汕头大学',
  'gxnu.edu.cn':'广西师范大学','glut.edu.cn':'桂林理工大学','hainanu.edu.cn':'海南大学','swufe.edu.cn':'西南财经大学',
  'swjtu.edu.cn':'西南交通大学','uestc.edu.cn':'电子科技大学','cdut.edu.cn':'成都理工大学','swpu.edu.cn':'西南石油大学',
  'xaut.edu.cn':'西安理工大学','snnu.edu.cn':'陕西师范大学','nwu.edu.cn':'西北大学','lzu.edu.cn':'兰州大学',
  'xju.edu.cn':'新疆大学','imu.edu.cn':'内蒙古大学','qhu.edu.cn':'青海大学','nxu.edu.cn':'宁夏大学'
});
const SCHOOL_CITY = {};
SCHOOL_PROFILES.forEach(p => { SCHOOL_CITY[p.school] = p.city; });
Object.assign(SCHOOL_CITY, { '北京航空航天大学':'北京','北京理工大学':'北京','中国人民大学':'北京',
  '北京师范大学':'北京','电子科技大学':'成都','大连理工大学':'大连','东北大学':'沈阳','山东大学':'济南',
  '厦门大学':'厦门','华南理工大学':'广州','重庆大学':'重庆','东南大学':'南京','中国科学技术大学':'合肥',
  '天津大学':'天津','南开大学':'天津','西北工业大学':'西安','吉林大学':'长春','湖南大学':'长沙','中南大学':'长沙' });
function schoolFromEmail(email) {
  const dom = String(email || '').toLowerCase().split('@')[1] || '';
  if (EDU_DOMAIN_SCHOOL[dom]) return EDU_DOMAIN_SCHOOL[dom];
  const parts = dom.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const cand = parts.slice(i).join('.');
    if (EDU_DOMAIN_SCHOOL[cand]) return EDU_DOMAIN_SCHOOL[cand];
  }
  return null;
}

/* ---- 交叉核对: 各方法信号互校, 强制正确学校 ----
   信号权重: 已知校园邮箱域名100 > 校园网具体学校90 > 同域名已认证90 > 未知教育域名60 > 自填10
   已知域名定校, 自填不一致强制纠正不放行假校名; 未知域名冒充已知学校直接拒绝,
   须用该校自己的邮箱/校园网/学生证; 同域名已有人认证成某校, 后来者只能是同一所;
   校园网具体学校与自填冲突拒绝; 邮箱已知时人在外校网络只记冲突, 以邮箱身份为准。 */
const KNOWN_SCHOOLS = new Set([].concat(Object.values(EDU_DOMAIN_SCHOOL),
  Object.values(SCHOOL_ALIAS), SCHOOL_PROFILES.map(p => p.school)));
function eduDomainOf(email) {
  const dom = String(email || '').toLowerCase().split('@')[1] || '';
  const parts = dom.split('.').filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    const cand = parts.slice(i).join('.');
    if (EDU_DOMAIN_SCHOOL[cand]) return cand;
  }
  if (/\.(edu|ac|sch)\.[a-z]{2}$/.test(dom)) return parts.slice(-3).join('.');
  if (/\.edu$/.test(dom)) return parts.slice(-2).join('.');
  return dom;
}
function crossCheckSchool(o) {
  const claimed = o.claimed || '', emailSchool = o.emailSchool || null;
  const probe = o.probe || null, rows = o.rows || [], domain = o.domain || '';
  const signals = [], conflicts = [];
  const netSchool = probe && probe.score >= 90 && probe.suggested_school
    ? canonicalSchool(probe.suggested_school) : null;
  if (emailSchool) signals.push({ k: 'edu_email_domain', school: emailSchool, w: 100 });
  if (netSchool) signals.push({ k: 'campus_network', school: netSchool, w: 90 });
  if (claimed) signals.push({ k: 'claimed', school: claimed, w: 10 });
  const peers = domain ? rows.filter(r => r.type === 'forum_verify' && r.status === 'approved'
    && r.edu_domain === domain && r.school) : [];
  const peerSchool = peers.length ? peers[0].school : null;
  if (peerSchool) signals.push({ k: 'domain_peers', school: peerSchool, w: 90, n: peers.length });
  if (emailSchool) {
    if (claimed && claimed !== emailSchool) conflicts.push('claimed_vs_email_domain');
    if (netSchool && netSchool !== emailSchool) conflicts.push('network_vs_email_domain');
    if (peerSchool && peerSchool !== emailSchool) conflicts.push('peers_vs_email_domain');
    return { school: emailSchool, corrected: Boolean(claimed && claimed !== emailSchool),
      confidence: netSchool === emailSchool || peerSchool === emailSchool ? 100 : 95,
      signals, conflicts, reject: null };
  }
  if (peerSchool && claimed && claimed !== peerSchool)
    return { school: peerSchool, corrected: false, confidence: 0, signals,
      conflicts: conflicts.concat('claimed_vs_domain_peers'),
      reject: '这个邮箱域名已经认证为「' + peerSchool + '」，不能再认证成「' + claimed + '」。学校填「' + peerSchool + '」再试，或走学生证人工审核。' };
  if (claimed && KNOWN_SCHOOLS.has(claimed) && netSchool !== claimed)
    return { school: claimed, corrected: false, confidence: 0, signals,
      conflicts: conflicts.concat('known_school_wrong_domain'),
      reject: '「' + claimed + '」要用它自己的校园邮箱认证，这个邮箱域名对不上。换该校邮箱，或连该校校园网一键认证，或走学生证人工审核。' };
  if (netSchool && claimed && claimed !== netSchool)
    return { school: netSchool, corrected: false, confidence: 0, signals,
      conflicts: conflicts.concat('claimed_vs_campus_network'),
      reject: '当前校园网识别为「' + netSchool + '」，和你填的「' + claimed + '」对不上，不能这样认证。填「' + netSchool + '」，或换自己的校园邮箱/学生证。' };
  if (!emailSchool && domain) signals.push({ k: 'edu_email_unmapped', school: claimed || null, w: 60 });
  return { school: claimed, corrected: false,
    confidence: netSchool && netSchool === claimed ? 90 : peerSchool ? 90 : 60,
    signals, conflicts, reject: null };
}
const probeCache = new Map();
const EDU_ASNS = { AS4538: 'CERNET', AS7497: 'CSTNET', AS23910: 'CERNET2' };
async function fetchJson(url, ms) {
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { signal: ctl.signal }); return await r.json().catch(() => null); }
  catch (e) { return null; } finally { clearTimeout(to); }
}
async function probeNetwork(req) {
  const ip = clientIp(req);
  const test = USE_SB ? '' : process.env.FORUM_TEST_PROBE; // defense: test hooks never in prod
  if (test) { try { const j = JSON.parse(test); return Object.assign({ ip_hash: sha('ip|' + ip).slice(0, 16) }, j); } catch (e) {} }
  const hit = probeCache.get(ip);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.v;
  let org = '', asn = '', city = '', region = '', country = '', ptr = '';
  const injected = USE_SB ? '' : process.env.FORUM_TEST_IPINFO;
  if (injected) {
    try { const j = JSON.parse(injected); org = clean(j.org, 120); asn = clean(j.asn, 20);
      city = clean(j.city, 40); ptr = clean(j.ptr, 120); country = clean(j.country, 40); } catch (e) {}
  } else if (ip && net.isIP(ip) && !isPrivateIp(ip)) {
    // 三个数据源并行, 任一回来有机构名就用, 不再单点超时整张识别失败
    const [a, b, c] = await Promise.all([
      fetchJson('https://ipwho.is/' + encodeURIComponent(ip), 2500),
      fetchJson('http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,country,regionName,city,isp,org,as', 2500),
      fetchJson('https://ipapi.co/' + encodeURIComponent(ip) + '/json/', 2500)
    ]);
    if (a && a.success !== false) {
      org = clean((a.connection && (a.connection.org || a.connection.isp)) || a.org || '', 120);
      asn = clean(a.connection && a.connection.asn ? 'AS' + a.connection.asn : '', 20);
      city = clean(a.city || '', 40); region = clean(a.region || '', 40); country = clean(a.country || '', 40);
    }
    if (b && b.status === 'success') {
      if (!org) org = clean(b.org || b.isp || '', 120);
      if (!asn && b.as) asn = clean(String(b.as).split(' ')[0], 20);
      if (!city) { city = clean(b.city || '', 40); region = clean(b.regionName || '', 40); country = clean(b.country || '', 40); }
      if (!/university|college|大学|学院|cernet|education/i.test(org) && b.org && /university|college|cernet|education/i.test(b.org)) org = clean(b.org, 120);
    }
    if (c && !c.error) {
      if (!org) org = clean(c.org || '', 120);
      if (!asn) asn = clean(c.asn || '', 20);
      if (!city) { city = clean(c.city || '', 40); region = clean(c.region || '', 40); country = clean(c.country_name || '', 40); }
    }
    try {
      const dns = require('dns').promises;
      const names = await Promise.race([dns.reverse(ip), new Promise(r => setTimeout(() => r([]), 1500))]);
      ptr = clean((names && names[0]) || '', 120);
    } catch (e) {}
  }
  const hay = (org + ' ' + ptr).toLowerCase();
  const asnEdu = !!EDU_ASNS[String(asn).toUpperCase()];
  const genericEdu = asnEdu || /cernet|cstnet|china education|教育科研|教育网|教育和科研/.test(hay);
  const specificEdu = /university|college|大学|学院|中学|school/.test(hay) && !genericEdu;
  const eduNet = genericEdu || specificEdu || /\.edu(\.cn)?\b|\.ac\.cn\b/.test(hay);
  let suggested = null;
  if (eduNet) {
    // 只认 PTR 里的完整教育域名, 不做子串匹配(旧版 limited 含 mit 误判 MIT)
    const ptrLow = ptr.toLowerCase();
    for (const dom in EDU_DOMAIN_SCHOOL) {
      if (ptrLow === dom || ptrLow.endsWith('.' + dom)) { suggested = EDU_DOMAIN_SCHOOL[dom]; break; }
    }
    if (!suggested) {
      const m = (org + ' ' + ptr).match(/([\u4e00-\u9fa5]{2,20}(?:大学|学院|中学|学校))/);
      if (m) suggested = m[1];
    }
    if (!suggested && specificEdu) {
      const m2 = org.match(/([A-Z][A-Za-z&.' -]{2,60}?(?:University|College|School))/);
      if (m2) suggested = m2[1].trim();
    }
  }
  const ptrSpecific = suggested && Object.keys(EDU_DOMAIN_SCHOOL).some(d => ptr.toLowerCase() === d || ptr.toLowerCase().endsWith('.' + d));
  const score = (specificEdu || ptrSpecific) && suggested ? 90 : genericEdu ? 60 : eduNet ? 50 : city ? 10 : 0;
  const v = { ip_hash: sha('ip|' + ip).slice(0, 16), org: org || null, asn: asn || null,
    city: city || null, region: region || null, country: country || null, ptr: ptr || null,
    edu_network: eduNet, generic_edu: genericEdu, specific_edu: specificEdu,
    suggested_school: suggested, score,
    next_step: score >= 90 ? 'one_tap' : eduNet ? 'edu_email' : 'edu_email_or_card',
    detail: score >= 90 ? '检测到校园网，已识别学校，一键确认即可'
      : eduNet ? '检测到教育网，填校园邮箱验码即可，学校名自动填'
      : '没识别到也没关系：自己填学校全称，再用校园邮箱验码或学生证审核就行' };
  // 识别为空多半是数据源超时, 只缓存60秒不锁死1小时
  probeCache.set(ip, { at: Date.now(), ttl: (org || asn) ? 3600000 : 60000, v });
  if (probeCache.size > 5000) { let n = probeCache.size - 4000;
    for (const k of probeCache.keys()) { if (n-- <= 0) break; probeCache.delete(k); } }
  return v;
}
async function forumIdentity(req, input) {
  const token = clean(req.headers['x-forum-token'] || (input && input.verify_token), 200);
  if (!token) return null;
  const rows = await forumAllRows();
  const idn = rows.find(r => r.type === 'forum_verify' && r.token_hash && safeEq(sha(token), r.token_hash)) || null;
  if (!idn) return null;
  const exp = idn.token_expires_at ? Date.parse(idn.token_expires_at)
    : (Date.parse(idn.createdAt || '') || 0) + 180 * 86400000;
  return exp > Date.now() ? idn : null;
}
function reservedNickname(nick) {
  return PROFILE_RESERVED.some(w => String(nick || '').toLowerCase().includes(w.toLowerCase()));
}
async function requireVerified(req, res, input) {
  const idn = await forumIdentity(req, input);
  if (!idn) { send(req, res, 401, { ok: false, need_verify: true,
    detail: '先完成学校认证才能发帖：校园邮箱验证码自动通过，或学生证人工审核' }); return null; }
  if (idn.status === 'approved' && idn.verify_expires_at && Date.parse(idn.verify_expires_at) < Date.now()) {
    send(req, res, 403, { ok: false, need_verify: true, verify_status: 'expired',
      detail: '认证已到期，请重新认证或申请转校友身份' }); return null; }
  if (idn.status !== 'approved') { send(req, res, 403, { ok: false, need_verify: true, verify_status: idn.status,
    detail: idn.status === 'pending' ? '待核验：凭证人工审核中，只能浏览，通过后才能发帖/建群/私聊/分享资料' : idn.status === 'frozen' ? '认证冻结复核中，权限已关闭' : '学校认证未通过，请补材料重新提交' }); return null; }
  return idn;
}
function forumMsgFields(input, maxText) {
  const text = clean(input.text, maxText || 2000);
  const sticker = clean(input.sticker, 20);
  if (sticker && !FORUM_STICKERS[sticker]) return { error: '表情包不存在' };
  let voice = null, dur = null;
  if (input.voice_data) {
    const v = String(input.voice_data);
    if (v.length > 900000) return { error: '语音太长，请控制在60秒内' };
    if (!/^data:audio\/(webm|mp4|ogg|mpeg|x-m4a|wav);base64,[A-Za-z0-9+/=]+$/.test(v))
      return { error: '语音格式不对' };
    voice = v;
    dur = Math.min(60, Math.max(1, Math.round(Number(input.voice_dur) || 1)));
  }
  let stickerImg = null;
  if (input.sticker_img) {
    const v = String(input.sticker_img);
    if (v.length > 700000) return { error: '表情包图片太大，换一张小一点的' };
    if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return { error: '表情包图片格式不对' };
    stickerImg = v;
  }
  if (!text && !sticker && !voice && !stickerImg) return { error: '写点内容，或发表情包/语音' };
  if (text && forumBad(text)) return { error: '内容含不允许发布的信息' };
  return { text, sticker: sticker || null, sticker_img: stickerImg, voice_data: voice, voice_dur: dur };
}
function forumMsgPublic(r) {
  return { msg_id: r.review_id, nickname: r.nickname, school: r.school, author_id: r.author_id || null,
    verified: Boolean(r.verified), text: r.text || '',
    sticker: r.sticker && FORUM_STICKERS[r.sticker] ? r.sticker : null, sticker_img: r.sticker_img || null,
    voice_data: r.voice_data || null, voice_dur: r.voice_dur || null, createdAt: r.createdAt };
}
async function forumNotice(toId, from, kind, postId, text) {
  if (!toId || (from && toId === from.verify_id)) return;
  const nid = 'FN-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
  await saveReview({ review_id: nid, order_id: nid, type: 'forum_notice', to_id: toId,
    from_id: from ? from.verify_id : null, nickname: from ? from.nickname : '', school: from ? from.school : '',
    kind, post_id: postId || null, text: clean(text, 200), read: false,
    rating: 0, approved: false, status: 'open', createdAt: now() });
}
async function forumMentions(text, from, postId) {
  const names = [...String(text || '').matchAll(/@([\u4e00-\u9fa5A-Za-z0-9_]{1,24})/g)].map(m => m[1]);
  if (!names.length) return;
  const rows = await forumAllRows();
  for (const u of rows.filter(r => r.type === 'forum_verify' && r.status === 'approved' && names.includes(r.nickname)))
    await forumNotice(u.verify_id, from, 'mention', postId, text);
}

/* ---- 交友层 forum-friends-v1: 好友/关注/拉黑/主页/动态 (Discord Pending + 小红书主页 + 贴吧等级) ---- */
function friendPairId(a, b) { return 'FF-' + sha([a, b].sort().join('|')).slice(0, 24); }
function followId(a, b) { return 'FW-' + sha(a + '>' + b).slice(0, 24); }
function blockId(a, b) { return 'FB-' + sha(a + '!' + b).slice(0, 24); }
function approvedUsers(rows) { return rows.filter(r => r.type === 'forum_verify' && r.status === 'approved'); }
function userById(rows, id) { return approvedUsers(rows).find(r => r.verify_id === id) || null; }
function friendRow(rows, a, b) { return rows.find(r => r.type === 'forum_friend' && r.review_id === friendPairId(a, b)) || null; }
function isBlocked(rows, a, b) { return rows.some(r => r.type === 'forum_block' && r.active &&
  ((r.from_id === a && r.to_id === b) || (r.from_id === b && r.to_id === a))); }
function relationOf(rows, meId, otherId) {
  if (!meId) return 'none';
  if (meId === otherId) return 'self';
  if (rows.some(r => r.type === 'forum_block' && r.active && r.from_id === meId && r.to_id === otherId)) return 'blocked';
  const f = friendRow(rows, meId, otherId);
  if (!f || f.status === 'rejected' || f.status === 'removed') return 'none';
  if (f.status === 'accepted') return 'friend';
  return f.from_id === meId ? 'outgoing' : 'incoming';
}
function friendIdsOf(rows, id) {
  return rows.filter(r => r.type === 'forum_friend' && r.status === 'accepted' &&
    (r.from_id === id || r.to_id === id)).map(r => r.from_id === id ? r.to_id : r.from_id);
}
function userCard(rows, u, me) {
  const mine = rows.filter(r => r.author_id === u.verify_id && r.approved && !r.anonymous);
  const lv = forumLevel(rows, u.verify_id);
  const last = mine.map(r => r.createdAt || '').sort().pop() || u.createdAt || '';
  return { user_id: u.verify_id, nickname: u.nickname, school: u.school, verified: true,
    badge: identityBadge(u), identity_type: identityOf(u), identity_label: IDENTITY[identityOf(u)].label,
    bio: u.bio || '', tags: u.profile_tags || [], avatar: u.avatar || null,
    level: lv.level, level_title: lv.title, points: lv.points,
    posts: mine.filter(r => r.type === 'forum_post').length,
    replies: mine.filter(r => r.type === 'forum_reply').length,
    resources: mine.filter(r => r.type === 'forum_resource').length,
    moments: mine.filter(r => r.type === 'forum_moment').length,
    friends: friendIdsOf(rows, u.verify_id).length,
    followers: rows.filter(r => r.type === 'forum_follow' && r.active && r.to_id === u.verify_id).length,
    following: rows.filter(r => r.type === 'forum_follow' && r.active && r.from_id === u.verify_id).length,
    relation: relationOf(rows, me && me.verify_id, u.verify_id),
    following_them: Boolean(me && rows.some(r => r.type === 'forum_follow' && r.active &&
      r.from_id === me.verify_id && r.to_id === u.verify_id)),
    same_school: Boolean(me && me.school && me.school === u.school),
    last_active_at: last, joined_at: u.createdAt || '' };
}
function momentPublic(r, meId) {
  return { moment_id: r.review_id, author_id: r.author_id, nickname: r.nickname, school: r.school,
    text: r.text || '', sticker: r.sticker && FORUM_STICKERS[r.sticker] ? r.sticker : null,
    likes: (r.liked_by || []).length, liked: Boolean(meId && (r.liked_by || []).includes(meId)),
    createdAt: r.createdAt };
}

/* ---- 凭证人工审核 + 多方核验单 ----
   凭证类型多选其一上传图片; 服务端验类型/魔数/大小, 只给管理员看,
   审核通过或拒绝后自动删除图片本体, 只留哈希/类型/尾号/结论。
   同一图片哈希跨账号复用拒绝; 同校担保只作参考, 永不单独自动通过。 */
const PROOF_TYPES = ['学生证', '校园卡', '录取通知书', '在读证明', '学籍证明截图', '教务或一卡通截图', '图书馆证', '教职工工牌', '在职证明', '毕业证', '学位证', '营业执照'];
function parseProofImage(v) {
  const m = String(v || '').match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m || m[2].length % 4 !== 0 || m[2].length > 700000) return null;
  let buf; try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return null; }
  if (buf.length < 100 || buf.length > 550000) return null;
  const magic = m[1] === 'png' ? buf.slice(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : m[1] === 'jpeg' ? (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    : (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP');
  if (!magic) return null;
  return { mime: 'image/' + m[1], bytes: buf.length,
    hash: crypto.createHash('sha256').update(buf).digest('hex') };
}
function cardNoSane(card) {
  if (!/^[A-Za-z0-9-]{6,24}$/.test(card)) return '学号格式不对（6到24位字母数字）';
  if (/^(\d)\1+$/.test(card)) return '学号不合理，请填真实学号';
  const y = Number(card.slice(0, 4)), cur = new Date().getFullYear();
  if (y >= 2010 && y <= 2099 && (y > cur + 1 || y < cur - 12))
    return '学号里的入学年份不合理，请核对学号';
  return null;
}
/* 多方核验单: 每方结论 一致/冲突/无信号 + 权重。
   强信号(已知邮箱域名100/校园网具体学校90/同域名已认证90)才可自动通过;
   弱信号(自填10/学号30/担保20/凭证待人工70)永不单独自动通过, 一律转人工。 */
function verifySheet(r, rows) {
  rows = rows || [];
  const sig = k => (r.cross_signals || []).find(x => x.k === k);
  const parties = [];
  const add = (party, conclusion, weight, detail) => parties.push({ party, conclusion, weight, detail });
  const claimed = r.claimed_school || (sig('claimed') && sig('claimed').school) || r.school;
  add('自填学校', claimed === r.school ? '一致' : '冲突', 10,
    '自填「' + (claimed || '未填') + '」，认证学校「' + r.school + '」' +
    (claimed === r.school ? '' : '（已按强信号强制纠正）'));
  if (r.edu_domain) {
    const known = sig('edu_email_domain');
    add('校园邮箱域名', known ? '一致' : '无信号', known ? 100 : 60,
      '域名 ' + r.edu_domain + (known ? ' 已映射到「' + known.school + '」，验证码已验' :
        ' 是教育域名但未收录映射，验证码已验，学校靠自填+交叉信号'));
  } else add('校园邮箱域名', '无信号', 0, '未用校园邮箱（学校可能没有校园邮箱，走凭证审核）');
  const net = sig('campus_network');
  if (net) add('校园网ASN/PTR', net.school === r.school ? '一致' : '冲突', 90,
    '校园网识别「' + net.school + '」' + (r.net_asn ? '，ASN ' + r.net_asn : '') +
    (r.net_org ? '，机构 ' + r.net_org : '') + (r.net_ptr ? '，PTR ' + r.net_ptr : ''));
  else if (r.net_asn || r.net_org) add('校园网ASN/PTR', '无信号', 0,
    '出口未识别到具体学校' + (r.net_asn ? '，ASN ' + r.net_asn : '') + (r.net_org ? '，机构 ' + r.net_org : ''));
  else add('校园网ASN/PTR', '无信号', 0, '未连校园网或未识别（不卡死，走邮箱/凭证）');
  const peers = r.edu_domain ? rows.filter(x => x.type === 'forum_verify' && x.status === 'approved' &&
    x.edu_domain === r.edu_domain && x.verify_id !== r.verify_id) : [];
  if (peers.length) add('同域名已认证', peers[0].school === r.school ? '一致' : '冲突', 90,
    '同域名已有 ' + peers.length + ' 人认证为「' + peers[0].school + '」');
  else add('同域名已认证', '无信号', 0, '同域名暂无已认证用户');
  if (r.proof_type) add('凭证图', r.status === 'approved' ? '一致' : r.status === 'rejected' ? '冲突' : '无信号', 70,
    r.proof_type + '，学号尾' + (r.card_last4 || '----') + '，图哈希 ' + String(r.proof_hash || '').slice(0, 12) +
    (r.proof_image ? '，待管理员看图核对学校/学号尾号' : '，图片本体已删除只留哈希'));
  else add('凭证图', '无信号', 0, r.method === 'student_card' ? '旧申请无凭证图，管理员重点核对' : '未走凭证通道');
  if (r.card_last4) add('学号', '一致', 30, '学号尾' + r.card_last4 + '，格式与入学年份已机检，只存哈希');
  else add('学号', '无信号', 0, '未填学号');
  const imgReuse = r.proof_hash ? rows.filter(x => x.type === 'forum_verify' &&
    x.proof_hash === r.proof_hash && x.verify_id !== r.verify_id) : [];
  const cardReuse = r.card_no_hash ? rows.filter(x => x.type === 'forum_verify' &&
    x.card_no_hash === r.card_no_hash && x.verify_id !== r.verify_id && x.school !== r.school) : [];
  add('同图/同学号复用', (imgReuse.length || cardReuse.length) ? '冲突' : '一致', 0,
    imgReuse.length ? '同一凭证图被其他申请用过' : cardReuse.length ? '同一学号按其他学校申请过' : '无复用记录');
  if (r.sponsor_id) add('同校担保', r.sponsor_school === r.school ? '一致' : '冲突', 20,
    '担保人 ' + (r.sponsor_nickname || '') + '（' + (r.sponsor_school || '') + '），只作人工参考不自动通过');
  else add('同校担保', '无信号', 0, '无担保（可选，不影响审核）');
  const myPosts = rows.filter(x => x.type === 'forum_post' && x.author_id === r.verify_id);
  const reports = rows.filter(x => x.type === 'forum_report' &&
    myPosts.some(p => p.post_id === x.post_id));
  add('举报/行为异常', reports.length ? '冲突' : '一致', 0,
    reports.length ? '名下帖子被举报 ' + reports.length + ' 次' : '无举报记录');
  const idType = identityOf(r);
  add('身份类型', IDENTITY[idType].adminOnly && r.method !== 'admin_grant' ? '冲突' : '一致', 0,
    IDENTITY[idType].label + '，徽章「' + identityBadge(r) + '」' +
    (r.identity_pending ? '，申请变更为「' + (IDENTITY[r.identity_pending] || {}).label + '」待审核' : ''));
  if (r.ocr_school_match != null || r.ocr_tail_match != null)
    add('凭证图OCR', (r.ocr_school_match && r.ocr_tail_match) ? '一致' : '冲突', 40,
      'OCR 学校名' + (r.ocr_school_match ? '对上' : '没对上') + '，学号尾号' + (r.ocr_tail_match ? '对上' : '没对上') + '（只存结论）');
  else if (r.proof_type) add('凭证图OCR', '无信号', 0, 'OCR 不可用或未提取，走人工核对清单');
  const simImg = r.proof_phash ? rows.filter(x => x.type === 'forum_verify' && x.verify_id !== r.verify_id &&
    x.proof_phash && hammingHex(x.proof_phash, r.proof_phash) <= 6 && x.card_no_hash !== r.card_no_hash) : [];
  if (r.proof_phash) add('图片感知相似', simImg.length ? '冲突' : '一致', 0,
    simImg.length ? '与 ' + simImg.length + ' 张他人凭证图高度相似（感知哈希）' : '感知哈希无相似复用');
  const sponsors = r.sponsors || (r.sponsor_id ? [{ id: r.sponsor_id, nickname: r.sponsor_nickname, school: r.sponsor_school, level: 1 }] : []);
  if (sponsors.length > 1) add('同校多人担保', '一致', Math.min(40, sponsors.reduce((n, x) => n + 8 + Math.min(7, (x.level || 1) - 1), 0)),
    sponsors.length + ' 位同校担保，等级加权，只作人工参考');
  const schoolCity = SCHOOL_CITY[r.school];
  if (r.net_city && schoolCity) add('IP城市粗一致', r.net_city.includes(schoolCity) || schoolCity.includes(r.net_city) ? '一致' : '无信号', 10,
    '出口城市 ' + r.net_city + '，学校城市 ' + schoolCity + '（粗粒度，出差旅行不扣分）');
  const hist = r.net_history || [];
  if (hist.length) { const okDays = hist.filter(h => h.school_match).length;
    add('多次校园网一致性', okDays ? '一致' : '无信号', Math.min(30, okDays * 10),
      '历史 ' + hist.length + ' 天信号，其中 ' + okDays + ' 天校园网与学校一致'); }
  if (r.email_kind) add('注册邮箱类型', r.email_kind === 'edu' ? '一致' : '无信号', r.email_kind === 'edu' ? 20 : 0,
    '邮箱类型 ' + r.email_kind);
  const devReuse = r.device_hash ? rows.filter(x => x.type === 'forum_verify' && x.verify_id !== r.verify_id &&
    x.device_hash === r.device_hash) : [];
  if (r.device_hash) add('设备/账号复用', devReuse.some(x => x.school !== r.school) ? '冲突' : devReuse.length ? '无信号' : '一致', 0,
    devReuse.length ? '同一设备哈希关联 ' + devReuse.length + ' 个其他认证' : '设备哈希无复用（只存哈希）');
  const officialDom = Object.keys(EDU_DOMAIN_SCHOOL).find(d => EDU_DOMAIN_SCHOOL[d] === r.school);
  add('学校官网域名对照', officialDom ? '一致' : '无信号', officialDom ? 15 : 0,
    officialDom ? '官网/邮箱域名库有 ' + officialDom + ' ↔ ' + r.school : '域名库暂未收录该校');
  const spot = parseInt(sha('spot|' + r.verify_id + '|' + new Date().toISOString().slice(0, 7)).slice(0, 4), 16) % 20 === 0;
  add('抽查/到期复验', r.verify_expires_at && Date.parse(r.verify_expires_at) < Date.now() ? '冲突' : '一致', 0,
    (spot ? '本月随机抽查命中，管理员可复验；' : '本月未抽中；') +
    (r.verify_expires_at ? '认证到期 ' + r.verify_expires_at.slice(0, 10) : '无到期（校友/官方/访客）'));
  const total = parties.reduce((n, p) => n + (p.conclusion === '一致' ? p.weight : p.conclusion === '冲突' ? -p.weight : 0), 0);
  const hardConflict = parties.some(p => p.conclusion === '冲突' && p.weight >= 40);
  const strong = parties.some(p => p.weight >= 90 && p.conclusion === '一致') ||
    (r.method === 'edu_email' && r.edu_domain);
  const conflicts = parties.filter(p => p.conclusion === '冲突').map(p => p.party);
  return { parties, conflicts,
    confidence: r.cross_confidence != null ? r.cross_confidence : null,
    decision: r.status === 'approved' ? '已通过（全开+免费周）'
      : r.status === 'pending' ? '转人工审核（待核验：只能浏览，不能发帖/建群/私聊/分享资料/领免费周）'
      : r.status === 'frozen' ? '冻结复核（权限关闭，管理员复核后恢复或驳回）'
      : '已拒绝（可补材料重提）',
    total_score: total, hard_conflict: hardConflict,
    auto_pass_basis: hardConflict ? '强冲突一票转人工/拒绝' : strong ? '强信号' : '弱信号永不自动通过，必须人工审核' };
}
/* ---- 身份类型体系 ----
   每类自己的核验方式/徽章/权限/免费周; 冒充其他身份拒绝, 被举报可冻结复核。
   官方/校园大使只能管理员授予, 自助申请一律拒绝。 */
const IDENTITY = {
  student_undergrad: { label:'本科生', badge:'学生', proof:['学生证','校园卡','在读证明','学籍证明截图','教务或一卡通截图','图书馆证'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  student_college: { label:'专科生', badge:'学生', proof:['学生证','校园卡','在读证明','学籍证明截图','教务或一卡通截图','图书馆证'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  student_master: { label:'研究生', badge:'研究生', proof:['学生证','校园卡','在读证明','学籍证明截图','教务或一卡通截图','图书馆证'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  student_phd: { label:'博士生', badge:'博士', proof:['学生证','校园卡','在读证明','学籍证明截图','教务或一卡通截图','图书馆证'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  freshman: { label:'准新生', badge:'准新生', proof:['录取通知书'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:false, resourceDownload:true, freeWeek:true, expiryDays:180 },
  teacher: { label:'教师', badge:'教师', proof:['教职工工牌','在职证明'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  staff: { label:'教职工', badge:'教职工', proof:['教职工工牌','在职证明'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  alumni: { label:'校友', badge:'校友', proof:['毕业证','学位证'],
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:false, expiryDays:0 },
  parent: { label:'家长', badge:'家长', proof:['在读证明','录取通知书'],
    campusPost:false, campusRead:true, dm:true, group:false, resourceShare:false, resourceDownload:true, freeWeek:false, expiryDays:365 },
  highschool: { label:'高中/中职生', badge:'中学生', proof:['学生证','校园卡'],
    campusPost:false, campusRead:false, dm:false, group:false, resourceShare:false, resourceDownload:true, freeWeek:false, expiryDays:365 },
  visitor: { label:'社会访客', badge:'访客', proof:[],
    campusPost:false, campusRead:false, dm:false, group:false, resourceShare:false, resourceDownload:false, freeWeek:false, expiryDays:0 },
  merchant: { label:'商家/机构', badge:'商家', proof:['营业执照'],
    campusPost:false, campusRead:false, dm:false, group:false, resourceShare:false, resourceDownload:false, freeWeek:false, expiryDays:365 },
  ambassador: { label:'校园大使/版主', badge:'校园大使', proof:[], adminOnly:true,
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:true, expiryDays:365 },
  official: { label:'官方', badge:'官方', proof:[], adminOnly:true,
    campusPost:true, campusRead:true, dm:true, group:true, resourceShare:true, resourceDownload:true, freeWeek:false, expiryDays:0 }
};
function identityOf(r) { return IDENTITY[r && r.identity_type] ? r.identity_type : 'student_undergrad'; }
function identityBadge(r) {
  const t = identityOf(r), d = IDENTITY[t];
  if (t === 'visitor') return '访客';
  if (t === 'official') return '✓ 官方';
  return '✓ ' + (r.school || '') + '·' + d.badge + (r.ambassador ? '·校园大使' : '');
}
function identityPerm(r, key) { return Boolean(IDENTITY[identityOf(r)][key]); }
function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let n = 0;
  for (let i = 0; i < a.length; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { n += x & 1; x >>= 1; } }
  return n;
}
/* OCR 可选通道: 本机/Railway 有 tesseract 或 OCR_CMD 时提取学校/学号尾号比对,
   只存结论不存全文; 不可用则无信号走人工清单。 */
async function ocrProof(imageData, school, cardLast4) {
  const cmd = process.env.OCR_CMD || 'tesseract';
  const m = String(imageData || '').match(/^data:image\/(png|jpeg|webp|gif);base64,(.+)$/);
  if (!m) return null;
  const fs = require('fs'), os = require('os'), path = require('path');
  const { execFile } = require('child_process');
  const tmp = path.join(os.tmpdir(), 'bk-ocr-' + crypto.randomBytes(6).toString('hex') + '.' + m[1]);
  try {
    fs.writeFileSync(tmp, Buffer.from(m[2], 'base64'), { mode: 0o600 });
    const text = await new Promise(resolve => {
      execFile(cmd, [tmp, 'stdout', '-l', 'chi_sim+eng'], { timeout: 8000, maxBuffer: 200000 },
        (e, out) => resolve(e ? null : String(out || '')));
    });
    if (text == null) return null;
    const flat = text.replace(/\s+/g, '');
    const digits = flat.replace(/\D/g, '');
    return { school_match: Boolean(school && flat.includes(school.replace(/大学$/, ''))),
      tail_match: Boolean(cardLast4 && digits.includes(cardLast4)) };
  } catch (e) { return null; } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
}
/* ---- 学生赚钱收益账本 ----
   来源: 大使邀请归因/资料下载分成/最佳回复答疑/活动组织。
   状态: pending待确认 -> available可提现 -> paid已提现(现金提现待拍板, 接口只记账)。
   防刷: 自邀/同设备/未活跃不计, 延迟到被邀人认证+活跃后发放, 冻结不发。 */
const EARN_RULES = {
  ambassador_invite_points: Number(process.env.EARN_AMB_INVITE_POINTS || 30),   // 大使每邀1位认证+活跃同学 +30积分(直接邀请, 无多级)
  resource_download_points: 2,   // 资料被下载作者+2/次(已有积分规则, 账本同步记)
  resource_unlock_share: Number(process.env.EARN_RESOURCE_SHARE || 0.7), // 资料解锁分享者70%
  ambassador_order_rate: Number(process.env.EARN_AMB_ORDER_RATE || 0.08), // 被邀人下单大使8%折积分
  best_reply_points: 15          // 最佳回复+15(已有)
};
function earnEntry(idn, source, points, note, status, orderId) {
  idn.earnings = idn.earnings || [];
  const e = { id: 'EN-' + Date.now().toString(36).toUpperCase() +
      crypto.randomBytes(3).toString('hex').toUpperCase(),
    source, points, yuan: Math.round(points) / 100, note: clean(note, 120),
    status: status || 'pending', order_id: orderId || null, at: now() };
  idn.earnings.push(e); idn.earnings = idn.earnings.slice(-200);
  return e;
}
function earningsSummary(idn) {
  const list = idn.earnings || [];
  const sum = st => list.filter(e => e.status === st).reduce((n, e) => n + e.points, 0);
  return { pending_points: sum('pending'), available_points: sum('available'),
    paid_points: sum('paid'), total_points: list.reduce((n, e) => n + e.points, 0),
    entries: list.slice(-50).reverse(),
    rule: '积分记录(100分=1元抵扣,兑换券下单直接减);只奖励直接邀请,自邀/刷号/同设备不计' };
}
async function settleAmbassadorRewards(idn, rows) {
  if (!idn.ambassador || idn.status !== 'approved') return 0;
  idn.ambassador_rewarded = idn.ambassador_rewarded || [];
  let granted = 0;
  for (const u of rows.filter(r => r.type === 'forum_verify' && r.invited_by === idn.verify_id &&
      r.status === 'approved')) {
    if (idn.ambassador_rewarded.includes(u.verify_id)) continue;
    if (u.device_hash && idn.device_hash && u.device_hash === idn.device_hash) continue; // 同设备不计
    const active = (u.checkins || []).length > 0 ||
      rows.some(r => (r.type === 'forum_post' || r.type === 'forum_reply') && r.author_id === u.verify_id);
    if (!active) continue; // 延迟到认证+活跃
    idn.ambassador_rewarded.push(u.verify_id);
    idn.invite_bonus = (idn.invite_bonus || 0) + EARN_RULES.ambassador_invite_points;
    earnEntry(idn, 'ambassador_invite', EARN_RULES.ambassador_invite_points,
      '邀请同学认证并活跃:' + u.nickname, 'available');
    granted++;
  }
  if (granted) await saveReview(idn);
  return granted;
}
function ambassadorStats(idn, rows) {
  const invited = rows.filter(r => r.type === 'forum_verify' && r.invited_by === idn.verify_id);
  const verified = invited.filter(r => r.status === 'approved' &&
    !(r.device_hash && idn.device_hash && r.device_hash === idn.device_hash));
  const active = verified.filter(u => (u.checkins || []).length > 0 ||
    rows.some(r => r.type === 'forum_post' && r.author_id === u.verify_id));
  const mine = rows.filter(r => r.author_id === idn.verify_id);
  const tasks = [
    { k:'invite_verified', label:'拉新认证同学', done: verified.length, target: 10 },
    { k:'campus_posts', label:'发校内帖', done: mine.filter(r => r.type === 'forum_post' && r.scope === 'school').length, target: 10 },
    { k:'resources', label:'补资料分享', done: mine.filter(r => r.type === 'forum_resource' && r.approved).length, target: 5 },
    { k:'answers', label:'答疑回复', done: mine.filter(r => r.type === 'forum_reply').length, target: 20 },
    { k:'activities', label:'活动组织帖', done: mine.filter(r => r.type === 'forum_post' && r.category === '活动').length, target: 3 }];
  const n = verified.length;
  const level = n >= 30 ? '金牌大使' : n >= 10 ? '银牌大使' : n >= 3 ? '铜牌大使' : '新晋大使';
  return { invited: invited.length, verified: verified.length, active: active.length,
    tasks, level, rewarded: (idn.ambassador_rewarded || []).length };
}
async function settleOrderEarnings(idn) {
  const pend = (idn.earnings || []).filter(e => e.status === 'pending' && e.order_id);
  if (!pend.length) return 0;
  let n = 0;
  for (const e of pend) {
    const o = await getOrder(e.order_id).catch(() => null);
    if (o && ['accepted','delivered','unlocked','balance_paid'].includes(o.status)) {
      e.status = 'available'; e.confirmed_at = now();
      idn.invite_bonus = (idn.invite_bonus || 0) + e.points; n++;
    } else if (o && ['cancelled','refunded'].includes(o.status)) {
      e.status = 'paid'; e.points = 0; e.note += '(订单取消/退款,作废)';
    }
  }
  if (n) await saveReview(idn);
  return n;
}
async function createVerification(fields) {
  const token = crypto.randomBytes(24).toString('hex');
  const vid = 'FV-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
  const r = Object.assign({ review_id: vid, verify_id: vid, order_id: vid, type: 'forum_verify',
    token_hash: sha(token), token_expires_at: new Date(Date.now() + 180 * 86400000).toISOString(),
    rating: 0, approved: false, createdAt: now() }, fields);
  if (!IDENTITY[r.identity_type]) r.identity_type = 'student_undergrad';
  const expDays = IDENTITY[r.identity_type].expiryDays;
  if (r.status === 'approved' && expDays && !r.verify_expires_at)
    r.verify_expires_at = new Date(Date.now() + expDays * 86400000).toISOString();
  if (r.status === 'approved' && !r.trial_granted && IDENTITY[r.identity_type].freeWeek) {
    grantTrialDays(r, TRIAL_DAYS); grantWelcomeCoupon(r); r.trial_granted = true;
  }
  await saveReview(r);
  return { row: r, token };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  try {
    if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204); return res.end(); }
    if (path.startsWith('/api/admin') || path.startsWith('/api/orders') || path.startsWith('/api/pay/'))
      await resolveAdminSession(req);
    if ((path.startsWith('/api/admin') || path.startsWith('/api/orders')) && isAdmin(req) && req.method !== 'OPTIONS')
      auditAdmin(req, 'ok');
    /* security-hardening-v2: wrong-secret brute force + scrape/abuse limits.
       Limits are per-IP per-minute and generous for campus NAT sharing one exit. */
    if (req.headers['x-admin-token'] && !isAdmin(req)) {
      if (secretBruteBlocked(req, 'admin')) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请稍后再试' });
      secretFailNote(req, 'admin');
    }
    if (req.headers['x-notify-secret'] && !(NOTIFY_SECRET && safeEq(req.headers['x-notify-secret'], NOTIFY_SECRET))) {
      if (secretBruteBlocked(req, 'notify')) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请稍后再试' });
      secretFailNote(req, 'notify');
    }
    {
      const rl = (limit, bucket) => rateLimited(req, limit, bucket);
      const tooFast = () => send(req, res, 429, { ok: false, detail: '太频繁，请稍后再试' });
      if (path.startsWith('/api/')) {
        if (req.method === 'GET' && /^\/api\/forum\/(posts|users|groups|schools|school-profiles|resources|learn|top10|leaderboards|levels|activities|activity|discover|feed|verify\/schools)$/.test(path) && rl(300, 'read-list')) return tooFast();
        if (req.method === 'GET' && /^\/api\/forum\/(friends|profile\/[^/]+)$/.test(path) && rl(180, 'read-social')) return tooFast();
        if (req.method === 'POST' && /^\/api\/forum\/(friends\/(respond|remove|block)|follow|profile|moments\/[^/]+\/like)$/.test(path) && rl(60, 'social-write')) return tooFast();
        if (req.method === 'GET' && /^\/api\/forum\/posts\/[^/]+$/.test(path) && rl(300, 'read-post')) return tooFast();
        if (req.method === 'GET' && /^\/api\/(forum\/(me|wallet|notices|dm|bookmarks|invite|trial|verify\/status|stickers)|auth\/me)$/.test(path) && rl(180, 'read-me')) return tooFast();
        if (req.method === 'GET' && /^\/api\/forum\/(dm|groups)\/[^/]+/.test(path) && rl(180, 'read-msg')) return tooFast();
        if (req.method === 'GET' && /^\/api\/orders\/[^/]+(\/files\/[^/]+)?$/.test(path) && rl(120, 'read-order')) return tooFast();
        if (req.method === 'POST' && /^\/api\/forum\/(checkin|redeem|invite\/redeem)$/.test(path) && rl(20, 'points-write')) return tooFast();
        if (req.method === 'POST' && /^\/api\/forum\/(follow-school|notices\/read|posts\/[^/]+\/(vote|best|status)|learn\/[^/]+\/done|groups\/[^/]+\/join|stickers\/[^/]+\/delete|resources\/[^/]+\/(download|like))$/.test(path) && rl(60, 'forum-write')) return tooFast();
        if (req.method === 'POST' && path === '/api/auth/profile' && rl(30, 'profile')) return tooFast();
        if (req.method === 'POST' && path === '/api/auth/change-password' && rl(10, 'change-pass')) return tooFast();
        if (req.method === 'POST' && path === '/api/auth/logout' && rl(30, 'logout')) return tooFast();
      }
    }
    if (req.method === 'GET' && (path === '/health' || path === '/api/health')) {
      const probe = await probeDb();
      /* HTTP 恒 200：平台部署/liveness 健康检查只看状态码，DB 故障若回 503
         会触发重启循环/部署判定失败，反而掩盖真因；故障如实写 body
         ok:false + status:'degraded' + db_ok/db_ms/db_status/db_error，监控须读 body。 */
      return send(req, res, 200, { ok: probe.db_ok, status: probe.db_ok ? 'ok' : 'degraded', service: 'order-api',
        db: USE_SB ? 'supabase' : 'memory',
        db_ok: probe.db_ok, db_ms: probe.db_ms, db_status: probe.db_status, db_error: probe.db_error, admin: Boolean(ADMIN || ADMIN_EMAILS.length), sign: Boolean(SIGN_SECRET),
        mail: mailConfigured(), mail_provider: mailProvider() || null,
        mail_last_ms: mailStats.last_ms, mail_last_provider: mailStats.last_provider, mail_last_at: mailStats.last_at, pay_notify: Boolean(NOTIFY_SECRET),
        pay_events: payEvents.length, last_pay_event_at: payEvents[0] ? payEvents[0].at : null,
        features: ['p0-trust-v1','auth', 'email-code', 'auth-register-code', 'mail-fast-fallback', 'orders', 'quote', 'pay-key', 'files', 'reviews', 'admin', 'alipay-notify', 'complaints', 'forum', 'forum-verify', 'forum-groups', 'forum-dm', 'forum-voice', 'forum-stickers', 'forum-like', 'forum-report', 'forum-bookmark', 'forum-level', 'forum-hot-sort', 'forum-verify-simple', 'forum-campus', 'forum-checkin', 'forum-mine', 'forum-notices', 'forum-poll', 'forum-best-reply', 'forum-follow-school', 'forum-custom-stickers', 'forum-resources', 'forum-learn', 'forum-badges', 'forum-points-discount', 'forum-school-boards', 'forum-top10', 'forum-invite', 'forum-anonymous', 'forum-activities', 'forum-post-status', 'forum-follow-notice', 'forum-invite-ladder', 'forum-levels-v2', 'forum-badge-progress', 'forum-seed-posts', 'forum-school-profiles', 'forum-school-tips', 'forum-free-week', 'forum-invite-trial', 'new-user-coupon', 'forum-verify-probe-v2', 'mail-branded-html', 'forum-verify-v3', 'forum-verify-cross', 'personal-center', 'personal-profile-merged', 'security-hardening-v2', 'verify-proof','verify-signals-v2','identity-types','onboarding','school-heat','ambassador','student-earnings', 'points-cap-20pct','admin-dashboard-v2','traffic-agg','merge14','library-fill-v1','admin-session-auth','avatar-upload-fix','perpay-hardening-v1','pay-expire-10m','forum-leaderboards','library-fill-v2','leaderboards-real-v1','health-db-probe-v1','auto-quote-v1','auto-quote-v2-instant-pay','perf-gzip-cache-v1','body-413-v1','forum-friends-v1','forum-profile-v1','forum-feed-v1','forum-follow-v1','auth-ip-history-v1','free-week-all-v1','fixb-20261229-v1','late-pay-auto-match-v1','visit-ip-v1','leaderboards-total-registered-v1','admin-xiaobai-v1','admin-xiaobai-v2','admin-xiaobai-v3','revise-note-v4'], time: now() });
    }
    if (req.method === 'GET' && path === '/') {
      return send(req, res, 200, { ok: true, service: 'order-api', health: '/health' });
    }
    if (req.method === 'GET' && path === '/api/reviews') {
      let rows=[]; try{ rows = await listReviews(true); }catch(e){ rows=[]; }
      return send(req, res, 200, { ok: true, reviews: rows.filter(r => !r.type).map(r => ({ rating: r.rating, text: r.text,
        service_type: r.service_type, at: r.createdAt })) });
    }
    if (req.method === 'GET' && path === '/api/admin/audit-log') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      return send(req, res, 200, { ok: true, events: adminAudit.slice(0, 100) });
    }
    if (req.method === 'GET' && path === '/api/admin/users') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const users = await adminUsers();
      return send(req, res, 200, { ok: true, count: users.length, users });
    }
    if (req.method === 'GET' && path === '/api/admin/search') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const q = clean(url.searchParams.get('q'), 100).toLowerCase(); if (!q) return send(req,res,400,{ok:false,detail:'q required'});
      const all = await listOrders(); const reviews = await listReviews(false).catch(()=>[]);
      const hit = (...v)=>v.some(x=>String(x||'').toLowerCase().includes(q));
      return send(req,res,200,{ok:true,
        orders: all.filter(o=>hit(o.order_id,o.contact,o.service_type,o.school,o.subject)).slice(0,50).map(o=>({order_id:o.order_id,status:o.status,status_label:LABELS[o.status]||o.status,service_type:o.service_type,school:o.school||null})),
        posts: reviews.filter(r=>r.type==='forum_post'&&hit(r.id,r.title,r.text,r.school,r.nick)).slice(0,50).map(r=>({id:r.id,title:r.title||'',school:r.school||null})),
        complaints: reviews.filter(r=>r.type==='complaint'&&hit(r.id,r.text,r.contact)).slice(0,50).map(r=>({id:r.id,text:String(r.text||'').slice(0,120)}))});
    }
    if (req.method === 'GET' && path === '/api/admin/recon') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows=(await listReviews(false)).filter(r=>r.type==='pay_recon');
      const kinds={}; rows.forEach(r=>kinds[r.kind]=(kinds[r.kind]||0)+1);
      const queues={pending_match:rows.filter(r=>['paid_unmatched','no_match'].includes(r.kind)).length,amount_mismatch:rows.filter(r=>r.kind==='amount_mismatch').length,late_paid:rows.filter(r=>r.kind==='late_paid').length,duplicate:rows.filter(r=>r.kind==='duplicate').length,notify_failed:webhookQueue.filter(w=>w.status==='failed').length};return send(req,res,200,{ok:true,count:rows.length,kinds,queues,queue:rows.slice(0,100),webhook_queue:webhookQueue.slice(0,50)});
    }
    if (req.method === 'POST' && path === '/api/admin/recon/retry') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      let n=0; for(const item of webhookQueue){ if(item.status==='pending'||item.status==='failed'){item.attempts=0;item.delivery_id='DL-'+crypto.randomBytes(6).toString('hex');deliverWebhook(item);n++;} }
      return send(req,res,200,{ok:true,retried:n});
    }
    if (req.method === 'GET' && (path === '/api/admin/pay-events' || path === '/api/pay/events')) {
      const okAuth = isAdmin(req) || (NOTIFY_SECRET && safeEq(req.headers['x-notify-secret'] || '', NOTIFY_SECRET));
      if (!okAuth) return denyAdmin(req, res);
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      return send(req, res, 200, { ok: true, count: payEvents.length, events: payEvents.slice(0, limit) });
    }
    if (req.method === 'POST' && (path === '/api/pay/alipay-notify' || path === '/api/pay/notify')) {
      if (rateLimited(req, 60, 'pay-notify')) { recordPayEvent({channel:'alipay',result:'rate_limited',status:429}); return send(req, res, 429, { ok: false, detail: 'too frequent' }); }
      if (!NOTIFY_SECRET) { recordPayEvent({channel:'alipay',result:'not_configured',status:503}); return send(req, res, 503, { ok: false, detail: 'pay notify not configured' }); }
      if (!safeEq(req.headers['x-notify-secret'] || '', NOTIFY_SECRET)) {
        recordPayEvent({channel:'alipay',result:'bad_secret',status:403});
        return send(req, res, 403, { ok: false, detail: 'forbidden' }); }
      return readBody(req, res, 65536, input => withPayLock(async () => {
        if (!input || typeof input !== 'object') { recordPayEvent({channel:'alipay',result:'invalid_json',status:400}); return send(req, res, 400, { ok: false, detail: 'invalid json' }); }
        const channel = path.endsWith('alipay-notify') ? 'alipay' : clean(input.channel, 20) || 'alipay';
        const pkg = clean(input.package, 100);
        const baseEv = { channel, package: pkg, title: clean(input.title,200), text: clean(input.text,500),
          notification_id: clean(input.notification_id || input.dedupe_key,200) || null, posted_at: clean(input.posted_at,50) || null };
        if ((channel === 'alipay' && pkg && pkg !== 'com.eg.android.AlipayGphone') ||
            (channel === 'wechat' && pkg && pkg !== 'com.tencent.mm')) {
          recordPayEvent(Object.assign({}, baseEv, {result:'package_mismatch',status:422,matched:false,amount:parseAmount(input)}));
          return send(req, res, 422, { ok: false, matched: false, detail: 'package mismatch' }); }
        const amount = parseAmount(input);
        if (!(amount > 0)) { recordPayEvent(Object.assign({}, baseEv, {result:'amount_not_found',status:422,matched:false,amount:null})); return send(req, res, 422, { ok: false, matched: false, detail: 'amount not found' }); }
        const notifyId = clean(input.notification_id || input.dedupe_key, 200) ||
          sha(channel + '|' + amount + '|' + clean(input.title,200) + '|' + clean(input.text,500) + '|' + clean(input.posted_at,50));
        const all = await listOrders(); await closeExpiredOrders(all);
        const dup = all.find(o => o.notify_id === notifyId && o.key_hash);
        if (dup) { recordPayEvent(Object.assign({}, baseEv, {result:'dedup',status:200,matched:true,amount,order_id:dup.order_id}));
          return send(req, res, 200, { ok: true, matched: true, dedup: true,
          order_id: dup.order_id, status: dup.status, key_issued: true }); }
        const t = Date.now();
        const cands = all.filter(o => o.status === 'quoted' && o.pay_amount &&
          Math.abs(o.pay_amount - amount) < 0.001 &&
          (!o.pay_expires_at || new Date(o.pay_expires_at).getTime() > t));
        if (!cands.length) {
          const lateCands = all.filter(o => o.status === 'pay_expired' && o.pay_amount &&
            Math.abs(o.pay_amount - amount) < 0.001 && !o.key_hash &&
            o.pay_status !== 'refunded' &&
            (!o.pay_expires_at || t - Date.parse(o.pay_expires_at) <= 7 * 864e5));
          if (lateCands.length === 1) {
            const late = lateCands[0];
            late.late_paid = true; late.late_paid_at = now();
            event(late, 'late_paid_matched', channel + ' 迟付精确到账 ' + amount + ',自动认单发密钥');
            await issueKey(late, amount, channel, notifyId);
            recordPayEvent(Object.assign({}, baseEv, { result: 'late_matched', status: 200,
              matched: true, amount, order_id: late.order_id, key_issued: true, late_paid: true }));
            return send(req, res, 200, { ok: true, matched: true, late_paid: true,
              order_id: late.order_id, status: late.status, key_issued: true });
          }
          if (lateCands.length > 1) {
            await reconQueue('ambiguous_late', { amount, channel, notification_id: notifyId,
              candidates: lateCands.map(o => o.order_id), posted_at: baseEv.posted_at });
            recordPayEvent(Object.assign({}, baseEv, { result: 'ambiguous_late', status: 409,
              matched: false, amount, candidates: lateCands.map(o => o.order_id) }));
            return send(req, res, 409, { ok: false, matched: false, amount, recon: 'ambiguous_late',
              detail: '多笔迟付同金额,已进人工对账', candidates: lateCands.map(o => o.order_id) });
          }
          await reconQueue('paid_unmatched', { amount, channel, notification_id: notifyId,
            order_id: null, posted_at: baseEv.posted_at });
          recordPayEvent(Object.assign({}, baseEv, { result: 'paid_unmatched', status: 202,
            matched: false, amount, order_id: null }));
          return send(req, res, 202, { ok: true, matched: false, amount, recon: 'paid_unmatched',
            detail: 'no quoted/late order with exact amount,已进对账队列' }); }
        if (cands.length > 1) { await reconQueue('ambiguous',{amount,channel,notification_id:notifyId,candidates:cands.map(o=>o.order_id)});
          recordPayEvent(Object.assign({}, baseEv, {result:'ambiguous',status:409,matched:false,amount,candidates:cands.map(o=>o.order_id)}));
          return send(req, res, 409, { ok: false, matched: false, amount,
          detail: 'ambiguous amount', candidates: cands.map(o => o.order_id) }); }
        const o = cands[0];
        await issueKey(o, amount, channel, notifyId);
        recordPayEvent(Object.assign({}, baseEv, {result:'matched',status:200,matched:true,amount,order_id:o.order_id,key_issued:true}));
        return send(req, res, 200, { ok: true, matched: true, order_id: o.order_id,
          status: o.status, key_issued: true });
      }));
    }
    if (req.method === 'POST' && path === '/api/pay/verify') {
      if (rateLimited(req, 30, 'pay-verify')) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input) return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const o = await getOrder(clean(input.order, 60));
        if (!o || !o.pay_amount) return send(req, res, 404, { ok: false, detail: '付款单不存在' });
        const amountOk = Math.abs(Number(input.amount) - o.pay_amount) < 0.001;
        const tailOk = Number(input.tail) === o.tail;
        const sigOk = Boolean(SIGN_SECRET) && Boolean(o.pay_sig) && safeEq(clean(input.sig, 64), o.pay_sig); // defense: fail closed
        const fresh = !o.pay_expires_at || new Date(o.pay_expires_at).getTime() > Date.now();
        return send(req, res, 200, { ok: amountOk && tailOk && sigOk && fresh });
      });
    }
    /* auth: email code / forgot password */
    if (req.method === 'POST' && path === '/api/auth/send-code') {
      if (rateLimited(req, 10, 'send-code')) return send(req, res, 429, { ok: false, detail: '发送太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input) return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const email = clean(input.email, 200).toLowerCase();
        const purpose = input.purpose === 'reset' ? 'reset' : 'register';
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
          return send(req, res, 422, { ok: false, detail: '邮箱格式不对' });
        if (!mailConfigured())
          return send(req, res, 503, { ok: false, mail_configured: false,
            detail: '邮箱验证码服务开通中（发信审核中），请先用邮箱加密码登录' });
        const key = codeKey(email, purpose), prev = mailCodes.get(key), t = Date.now();
        const day = new Date().toISOString().slice(0, 10);
        if (prev && t - prev.lastSent < MAIL_COOLDOWN_MS)
          return send(req, res, 429, { ok: false, detail: '验证码刚发过，请30秒后再试，旧码也能用' });
        const count = prev && prev.day === day ? prev.count : 0;
        if (count >= 8)
          return send(req, res, 429, { ok: false, detail: '今天发送次数已达上限，明天再试' });
        try {
          // 防枚举：reset 只给已注册邮箱真发，register 只给未注册真发，对外口径一致
          const existsP = getUser(email); warmMail();
          const exists = Boolean(await existsP);
          const shouldSend = purpose === 'reset' ? exists : !exists;
          let sent = null;
          if (shouldSend) {
            sent = await sendVerification(email, purpose,
              code => '【宝库】验证码 ' + code,
              code => '【宝库】你的验证码是 ' + code + '，10分钟内有效。不是你本人操作请忽略，不要把验证码告诉任何人。官网 baoku.cc.cd',
              { title: purpose === 'reset' ? '重置宝库密码' : '注册宝库账号',
                note: purpose === 'reset' ? '你正在重置宝库账号密码，请输入下面的验证码。'
                                          : '欢迎来到宝库，请输入下面的验证码完成注册。' });
          } else {
            await new Promise(r => setTimeout(r, 700)); // 抹平真发/假发时差防枚举
            mailCodes.set(key, { hash: '', salt: '', exp: 0, attempts: 99, lastSent: Date.now(), day, count: count + 1 });
          }
          return send(req, res, 200, { ok: true, mail_configured: true, // defense: no provider/ms differential (anti-enumeration)
            detail: '验证码已发送，通常1分钟内到，' + (sent ? sent.minutes : 10) + '分钟内有效；没到先看垃圾箱，30秒后可重发，旧码也能用' });
        } catch (e) { console.error('send-code', e.message);
          return send(req, res, 502, { ok: false, mail_configured: true,
            detail: '验证码发送失败（发信服务审核或配置未就绪），请稍后再试' }); }
      });
    }
    if (req.method === 'POST' && (path === '/api/auth/forgot' || path === '/api/auth/reset-password')) {
      if (rateLimited(req, 10, 'forgot')) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input) return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const email = clean(input.email, 200).toLowerCase();
        const np = String(input.new_password || input.password || '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
          return send(req, res, 422, { ok: false, detail: '邮箱格式不对' });
        if (np.length < 8 || np.length > 128) return send(req, res, 422, { ok: false, detail: '新密码8到128位' });
        if (!await verifyCode(email, 'reset', input.code))
          return send(req, res, 401, { ok: false, detail: '验证码不对或已过期，请重新发送' });
        try {
          const u = await getUser(email);
          if (!u) return send(req, res, 401, { ok: false, detail: '验证码不对或已过期，请重新发送' });
          const salt = crypto.randomBytes(16).toString('hex');
          await updateUser(email, { salt, hash: await hashPassAsync(np, salt) });
          await dropAllSessions(email);
          return send(req, res, 200, { ok: true, detail: '密码已重置，请用新密码登录' });
        } catch (e) { console.error('forgot', e.message);
          return send(req, res, 503, { ok: false, detail: '账号服务暂时不可用，请稍后再试' }); }
      });
    }
    /* auth */
    if (req.method === 'POST' && (path === '/api/auth/register' || path === '/api/auth/login')) {
      if (rateLimited(req, 20, 'auth-orders')) return send(req, res, 429, { ok: false, detail: '提交太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input) return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const email = clean(input.email, 200).toLowerCase(), pass = String(input.password || '');
        if (pass.length > 128) return send(req, res, 422, { ok: false, detail: '密码太长' });
        const phone = clean(input.phone, 30);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || pass.length < 8)
          return send(req, res, 422, { ok: false, detail: '邮箱格式不对，或密码少于8位' });
        if (phone && !/^[+0-9][0-9 -]{5,20}$/.test(phone))
          return send(req, res, 422, { ok: false, detail: '手机号格式不对' });
        try {
          if (path.endsWith('register')) {
            // defense: ADMIN_EMAILS registration must prove mailbox ownership even if mail config drops,
            // otherwise anyone could register the admin email first and inherit admin role.
            if (roleOf(email) === 'admin' && !await verifyCode(email, 'register', input.code))
              return send(req, res, 401, { ok: false, detail: '管理员邮箱注册必须填邮箱验证码，请先发送验证码' });
            if ((REQUIRE_EMAIL_CODE || mailConfigured() || input.code) && roleOf(email) !== 'admin' && !await verifyCode(email, 'register', input.code))
              return send(req, res, 401, { ok: false, detail: '邮箱验证码不对或已过期，请重新发送' });
            const salt = crypto.randomBytes(16).toString('hex');
            if (!await createUser(email, salt, await hashPassAsync(pass, salt), phone, clientIp(req)))
              return send(req, res, 409, { ok: false, detail: '这个邮箱注册过啦，直接登录吧' });
          } else {
            const lfKey = email + '|' + clientIp(req); // defense: per email+ip, no locking out victim from other IPs
            const lf = (loginFails.get(lfKey) || []).filter(x => Date.now() - x < 600000);
            if (lf.length >= 10) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请10分钟后再试' });
            const u = await getUser(email);
            const probeHash = await hashPassAsync(pass, u ? u.salt : 'baoku-dummy-salt-0000');
            if (!u || !safeEq(probeHash, u.hash)) {
              lf.push(Date.now()); loginFails.set(lfKey, lf);
              return send(req, res, 401, { ok: false, detail: '邮箱或密码不对哦' }); }
            loginFails.delete(lfKey);
          }
          const token = crypto.randomBytes(32).toString('hex');
          await createSession(token, email);
          await recordAuthIp(email, clientIp(req), path.endsWith('register') ? 'register' : 'login');
          const u = await getUser(email);
          return send(req, res, 200, { ok: true, token, user: publicUser(email, (u && u.phone) || phone) });
        } catch (e) { console.error('auth', e.message);
          return send(req, res, 503, { ok: false, detail: '账号服务暂时不可用，请稍后再试' }); }
      });
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      await dropSession(req); return send(req, res, 200, { ok: true });
    }
    if (req.method === 'GET' && path === '/api/auth/me') {
      const email = await authUser(req);
      if (!email) return send(req, res, 401, { ok: false, detail: '未登录' });
      const u = await getUser(email);
      const orders = await listOrders(o => o.user_email === email);
      const groups = { unpaid: ['pending_clarify', 'quoted'], making: ['deposit_paid', 'in_progress', 'revising'],
        review: ['preview'], done: ['accepted', 'balance_paid', 'unlocked', 'delivered'] };
      const summary = { total: orders.length };
      for (const k in groups) summary[k] = orders.filter(o => groups[k].includes(o.status)).length;
      return send(req, res, 200, { ok: true, user: publicUser(email, (u && u.phone) || '', await getProfile(email)),
        orders: orders.map(o => publicOrder(o, false)), order_summary: summary });
    }
    if (req.method === 'POST' && path === '/api/auth/change-password') {
      const email = await authUser(req);
      if (!email) return send(req, res, 401, { ok: false, detail: '未登录' });
      return readBody(req, res, 65536, async input => {
        const u = await getUser(email);
        if (!u || !safeEq(await hashPassAsync(String(input.old_password || ''), u.salt), u.hash))
          return send(req, res, 401, { ok: false, detail: '原密码不对' });
        const np = String(input.new_password || '');
        if (np.length < 8 || np.length > 128) return send(req, res, 422, { ok: false, detail: '新密码8到128位' });
        const salt = crypto.randomBytes(16).toString('hex');
        await updateUser(email, { salt, hash: await hashPassAsync(np, salt) });
        await dropOtherSessions(req, email);
        return send(req, res, 200, { ok: true });
      });
    }
    if (req.method === 'POST' && path === '/api/auth/profile') {
      const email = await authUser(req);
      if (!email) return send(req, res, 401, { ok: false, detail: '未登录' });
      return readBody(req, res, 262144, async input => {
        const u = await getUser(email);
        let phone = (u && u.phone) || '';
        if (input.phone !== undefined) {
          phone = clean(input.phone, 30);
          if (phone && !/^[+0-9][0-9 -]{5,20}$/.test(phone))
            return send(req, res, 422, { ok: false, detail: '手机号格式不对' });
          await updateUser(email, { phone });
        }
        const p = await getProfile(email);
        if (input.nickname !== undefined) p.nickname = clean(input.nickname, 24);
        if (input.title !== undefined) p.title = clean(input.title, 12);
        if (input.signature !== undefined) p.signature = clean(input.signature, 60);
        if (input.avatar !== undefined) {
          const av = String(input.avatar || '');
          const okAv = av === '' || /^color:(gold|teal|violet|rose|blue|green)$/.test(av) ||
            (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(av) && av.length <= 180000);
          if (!okAv) return send(req, res, 422, { ok: false, detail: '头像格式不对：请选JPG/PNG/WebP/GIF照片，HEIC原图请先截图再上传' });
          p.avatar = av;
        }
        if (roleOf(email) !== 'admin' && PROFILE_RESERVED.some(w =>
            (p.nickname + p.title).toLowerCase().includes(w.toLowerCase())))
          return send(req, res, 422, { ok: false, detail: '昵称和头衔不能冒充官方，换一个吧' });
        if (forumBad(p.nickname + p.title + p.signature))
          return send(req, res, 422, { ok: false, detail: '资料含不允许发布的信息' });
        await saveProfile(email, p);
        return send(req, res, 200, { ok: true, user: publicUser(email, phone, p) });
      });
    }
    /* orders create/list */
    if (req.method === 'POST' && path === '/api/orders') {
      if (rateLimited(req, 20, 'orders')) return send(req, res, 429, { ok: false, detail: '提交太频繁，请稍后再试' });
      const userEmail = await authUser(req);
      return readBody(req, res, 65536, input => withPayLock(async () => {
        if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const subject = clean(input.subject, 200), contact = clean(input.contact, 200);
        const requirements = clean(input.requirements, 5000);
        if (!subject || contact.length < 5 || requirements.length < 20)
          return send(req, res, 422, { ok: false, detail: '科目、联系方式（至少5位）、需求说明（至少20字）必填' });
        const rawClientKey = clean(input.idempotency_key || input.client_key, 5000);
        const clientKey = rawClientKey ? sha(rawClientKey) : '';
        let allHint = null;
        if (clientKey) {
          const allOrders = await listOrders(); allHint = allOrders;
          const dup = allOrders.filter(o => o.client_key === clientKey &&
            (o.contact === contact || (userEmail && o.user_email === userEmail)))[0];
          if (dup) { const ph=sha([subject,contact,requirements,clean(input.service_type,100),clean(input.tier,100)].join('|'));
            if(dup.payload_hash && dup.payload_hash!==ph) return send(req,res,409,{ok:false,detail:'幂等键已用但下单参数不同,请换新幂等键重新下单',order_id:dup.order_id});
            await autoQuoteOrder(dup);
            return send(req, res, 200, { ok: true, dedup: true, order_id: dup.order_id,
            status: dup.status, status_label: LABELS[dup.status], order: publicOrder(dup, false) }); }
        }
        const o = { order_id: 'BK' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase() + (seq++),
          subject, type: clean(input.type, 50), service_type: clean(input.service_type, 100),
          delivery_format: clean(input.delivery_format, 50), tier: clean(input.tier, 100),
          school: clean(input.school, 200), requirements, contact, user_email: userEmail,
          deadline: clean(input.deadline, 50) || null, notes: clean(input.notes, 2000),
          invite_code: clean(input.invite_code, 20).toUpperCase() || null,
          client_key: clientKey || null, payload_hash: sha([subject,contact,requirements,clean(input.service_type,100),clean(input.tier,100)].join('|')), site_id:'baoku', pay_account_id:null, version:1, pay_status:null, status: 'pending_clarify', client_ip: clientIp(req), createdAt: now(), events: [] };
        /* legacy homework-order fusion: collision guard, rush flag, verification record, delivery note */
        try { const pool = allHint || await listOrders(); const active=['pending_clarify','quoted','deposit_paid','in_progress','preview','revising'];
          const hits=pool.filter(x=>active.includes(x.status)&&x.subject===o.subject&&x.service_type===o.service_type&&(!o.school||!x.school||x.school===o.school));
          o.collision_note=hits.length?('同科目同服务在途'+hits.length+'单,制作须差异化,勿撞题'):'';
        } catch(e){ o.collision_note=''; }
        const dl=o.deadline?Date.parse(o.deadline):NaN, hrs=isNaN(dl)?null:(dl-Date.now())/36e5;
        o.rush_level=hrs===null?null:(hrs<=24?'24h加急':(hrs<=48?'48h加急':'正常'));
        o.revision_quota=/精修|5/.test(o.tier||'')?5:(/进阶|3/.test(o.tier||'')?3:1);
        o.verification={requirements:false,format:false,files_open:false,review:false,approved:false};
        o.delivery_note='交付说明:成果清单/交付格式/剩余修改次数以订单页为准;先看预览,意见逐条写清。';
        event(o, 'created', '已提交'+(o.rush_level?'·'+o.rush_level:''));
        await saveOrder(o);
        await autoQuoteOrder(o, allHint);
        notify('order_created', o);
        return send(req, res, 201, { ok: true, order_id: o.order_id, status: o.status,
          status_label: LABELS[o.status], order: publicOrder(o, false) });
      }));
    }
    if (req.method === 'GET' && path === '/api/orders') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const orders = await listOrders();
      if (freeWeekActive()) for (const o of orders) await autoQuoteOrder(o, orders);
      return send(req, res, 200, { ok: true, orders: orders.map(o => publicOrder(o, true)) });
    }
    if (req.method === 'GET' && path === '/api/admin/export.csv') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const orders = await listOrders();
      const esc = v => { let s = String(v == null ? '' : v); // defense: CSV formula injection
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
      const csv = 'order_id,status,subject,service_type,contact,user_email,quote_amount,pay_amount,createdAt\n' +
        orders.map(o => [o.order_id, o.status, o.subject, o.service_type, o.contact, o.user_email,
          o.quote_amount, o.pay_amount, o.createdAt].map(esc).join(',')).join('\n');
      cors(req, res);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(csv);
    }

    /* ---- forum school verification (strong audit) ---- */
    if (req.method === 'GET' && path === '/api/forum/verify/schools') {
      const q = clean(url.searchParams.get('q'), 60);
      const set = new Set(SCHOOL_PROFILES.map(p => p.school));
      for (const d in EDU_DOMAIN_SCHOOL) set.add(EDU_DOMAIN_SCHOOL[d]);
      for (const a in SCHOOL_ALIAS) set.add(SCHOOL_ALIAS[a]);
      try { const rows = await forumAllRows();
        for (const r of rows) if (r.type === 'forum_verify' && r.status === 'approved' && r.school) set.add(r.school);
      } catch (e) {}
      let list = Array.from(set);
      if (q) { const canon = canonicalSchool(q);
        list = list.filter(x => x.includes(q) || x.includes(canon) ||
          Object.keys(SCHOOL_ALIAS).some(a => a.includes(q) && SCHOOL_ALIAS[a] === x)); }
      return send(req, res, 200, { ok: true, schools: list.slice(0, 30) });
    }
    if (req.method === 'GET' && path === '/api/forum/verify/probe') {
      if (rateLimited(req, 30, 'forum-probe')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      const p = await probeNetwork(req);
      return send(req, res, 200, Object.assign({ ok: true }, p));
    }
    if (req.method === 'POST' && path === '/api/forum/verify/quick') {
      if (rateLimited(req, 10, 'forum-quick')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 65536, async input => {
        const nickname = clean(input && input.nickname, 24);
        if (!nickname) return send(req, res, 422, { ok: false, detail: '请填昵称' });
        if (reservedNickname(nickname)) return send(req, res, 422, { ok: false, detail: '昵称不能冒充官方，换一个吧' });
        const claimedQ = canonicalSchool(clean(input && input.school, 60));
        const p = await probeNetwork(req);
        if (claimedQ && p.suggested_school && claimedQ !== canonicalSchool(p.suggested_school))
          return send(req, res, 422, { ok: false, cross_conflict: true,
            detail: '当前校园网识别为「' + p.suggested_school + '」，和你填的「' + claimedQ + '」对不上。学校改成识别结果，或用校园邮箱/学生证认证。' });
        if (!(p.score >= 90 && p.suggested_school && validSchoolName(p.suggested_school)))
          return send(req, res, 403, { ok: false, need_step: p.next_step, probe: p,
            detail: '当前网络不能一键认证：' + p.detail });
        const rows = await forumAllRows();
        if (rows.some(r => r.type === 'forum_verify' && r.status === 'approved' && r.ip_hash === p.ip_hash && r.nickname === nickname))
          return send(req, res, 409, { ok: false, detail: '这个昵称已在当前校园网认证过' });
        const { row, token } = await createVerification({ nickname, school: p.suggested_school,
          method: 'campus_network', status: 'approved', approved: true, reviewedAt: now(),
          reviewer: 'auto-campus-net', ip_hash: p.ip_hash, net_org: p.org, net_asn: p.asn,
          net_city: p.city, probe_score: p.score, lan_key: lanKey(req),
          cross_signals: [{ k: 'campus_network', school: p.suggested_school, w: 90 }],
          cross_conflicts: [], cross_confidence: claimedQ ? 95 : 90 });
        notify('forum_verified', { order_id: row.verify_id, status: 'approved', service_type: p.suggested_school });
        return send(req, res, 201, { ok: true, verify_id: row.verify_id, verify_token: token,
          nickname, school: p.suggested_school, status: 'approved', trial: trialInfo(row),
          detail: '校园网识别通过，已挂上 ' + p.suggested_school + '；新用户免费一星期已开通，5元新人券已到账' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/verify/start') {
      if (rateLimited(req, 10, 'forum-verify')) return send(req, res, 429, { ok: false, detail: '发送太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const nickname = clean(input.nickname, 24);
        const idTypeC = IDENTITY[input.identity_type] ? input.identity_type : 'student_undergrad';
        if (IDENTITY[idTypeC].adminOnly || ['parent','highschool','visitor','merchant'].includes(idTypeC))
          return send(req, res, 422, { ok: false, detail: IDENTITY[idTypeC].label + '不能用校园邮箱自助认证，请走凭证人工审核' });
        const email = clean(input.edu_email, 200).toLowerCase();
        const claimedS = canonicalSchool(clean(input.school, 60));
        const emailSchoolS = schoolFromEmail(email);
        const school = emailSchoolS || claimedS;
        if (!nickname) return send(req, res, 422, { ok: false, detail: '请填昵称' });
        if (reservedNickname(nickname)) return send(req, res, 422, { ok: false, detail: '昵称不能冒充官方，换一个吧' });
        if (!validSchoolName(school)) return send(req, res, 422, { ok: false, detail: '请填学校全称，例如 XX大学 / XX中学' });
        if (!isEduEmail(email)) return send(req, res, 422, { ok: false,
          detail: '要用校园邮箱认证（.edu.cn / .edu / .ac.cn 结尾），普通邮箱不行；没有校园邮箱走学生证人工审核' });
        const rows = await forumAllRows();
        const probeS = (!emailSchoolS && KNOWN_SCHOOLS.has(claimedS))
          ? await probeNetwork(req).catch(() => null) : null;
        const crossS = crossCheckSchool({ claimed: claimedS, emailSchool: emailSchoolS,
          probe: probeS, rows, domain: eduDomainOf(email) });
        if (crossS.reject) return send(req, res, 422, { ok: false, cross_conflict: true,
          school: crossS.school, detail: crossS.reject });
        if (rows.some(r => r.type === 'forum_verify' && r.status === 'approved' && r.edu_hash === sha(email)))
          return send(req, res, 409, { ok: false, detail: '这个校园邮箱已经认证过了' });
        const testCode = USE_SB ? '' : (process.env.FORUM_TEST_CODE || ''); // defense: no test code in prod
        if (testCode) {
          const salt = crypto.randomBytes(8).toString('hex');
          mailCodes.set(codeKey(email, 'school'), { hash: sha(salt + ':' + testCode), salt,
            exp: Date.now() + 300000, attempts: 0, lastSent: Date.now(),
            day: new Date().toISOString().slice(0, 10), count: 1 });
          return send(req, res, 200, { ok: true, school, school_corrected: crossS.corrected,
            detail: crossS.corrected ? '学校按邮箱域名强制核对为「' + school + '」，验证码已发送' : '验证码已发送到校园邮箱' });
        }
        if (!mailConfigured()) return send(req, res, 503, { ok: false,
          detail: '发信服务未开通，请走学生证人工审核' });
        const key = codeKey(email, 'school'), prev = mailCodes.get(key), t = Date.now();
        const day = new Date().toISOString().slice(0, 10);
        if (prev && t - prev.lastSent < MAIL_COOLDOWN_MS)
          return send(req, res, 429, { ok: false, detail: '验证码刚发过，请30秒后再试，旧码也能用' });
        const count = prev && prev.day === day ? prev.count : 0;
        if (count >= 8) return send(req, res, 429, { ok: false, detail: '今天发送次数已达上限' });
        try {
          warmMail();
          const sent = await sendVerification(email, 'school',
            code => '【宝库】学校认证验证码 ' + code,
            code => '【宝库】你正在认证学校「' + school + '」，验证码 ' + code + '，10分钟内有效。不是你本人操作请忽略。官网 baoku.cc.cd',
            { title: '宝库论坛学校认证', note: '你正在认证学校「' + school + '」，请输入下面的验证码，认证通过后校名会挂在你的帖子旁。' });
          return send(req, res, 200, { ok: true, provider: sent.provider, server_ms: sent.ms,
            school, school_corrected: crossS.corrected,
            detail: (crossS.corrected ? '学校按邮箱域名强制核对为「' + school + '」。' : '') +
              '验证码已发送到校园邮箱 ' + maskEmail(email) + '，通常1分钟内到，没到看垃圾箱，30秒后可重发，旧码也能用' });
        } catch (e) { console.error('forum verify send', e.message);
          return send(req, res, 502, { ok: false, detail: '验证码发送失败，请稍后再试或走学生证人工审核' }); }
      });
    }
    if (req.method === 'POST' && path === '/api/forum/verify/confirm') {
      if (rateLimited(req, 20, 'forum-verify-confirm')) return send(req, res, 429, { ok: false, detail: '尝试太频繁' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const nickname = clean(input.nickname, 24);
        const idTypeC = IDENTITY[input.identity_type] ? input.identity_type : 'student_undergrad';
        if (IDENTITY[idTypeC].adminOnly || ['parent','highschool','visitor','merchant'].includes(idTypeC))
          return send(req, res, 422, { ok: false, detail: IDENTITY[idTypeC].label + '不能用校园邮箱自助认证，请走凭证人工审核' });
        if (reservedNickname(nickname)) return send(req, res, 422, { ok: false, detail: '昵称不能冒充官方，换一个吧' });
        const email = clean(input.edu_email, 200).toLowerCase();
        const claimedC = canonicalSchool(clean(input.school, 60));
        const emailSchoolC = schoolFromEmail(email);
        if (!nickname || !validSchoolName(emailSchoolC || claimedC) || !isEduEmail(email))
          return send(req, res, 422, { ok: false, detail: '昵称、学校全称、校园邮箱都要填对' });
        if (!await verifyCode(email, 'school', input.code))
          return send(req, res, 401, { ok: false, detail: '验证码不对或已过期，请重新发送' });
        const rows = await forumAllRows();
        if (rows.some(r => r.type === 'forum_verify' && r.status === 'approved' && r.edu_hash === sha(email)))
          return send(req, res, 409, { ok: false, detail: '这个校园邮箱已经认证过了' });
        const probeC = emailSchoolC ? null : await probeNetwork(req).catch(() => null);
        const cross = crossCheckSchool({ claimed: claimedC, emailSchool: emailSchoolC,
          probe: probeC, rows, domain: eduDomainOf(email) });
        if (cross.reject) return send(req, res, 422, { ok: false, cross_conflict: true,
          school: cross.school, cross_signals: cross.signals, detail: cross.reject });
        const school = cross.school;
        const { row, token } = await createVerification({ nickname, school, method: 'edu_email',
          identity_type: idTypeC, email_kind: 'edu',
          device_hash: /^[a-f0-9]{16,64}$/.test(clean(input.device_hash, 64)) ? clean(input.device_hash, 64) : null,
          edu_hash: sha(email), edu_masked: maskEmail(email), edu_domain: eduDomainOf(email),
          net_org: probeC ? probeC.org : null, net_asn: probeC ? probeC.asn : null,
          net_ptr: probeC ? probeC.ptr : null,
          cross_signals: cross.signals, cross_conflicts: cross.conflicts,
          cross_confidence: cross.confidence, claimed_school: claimedC || null,
          status: 'approved', approved: true, reviewedAt: now(), reviewer: 'auto-edu-email-cross' });
        notify('forum_verified', { order_id: row.verify_id, status: 'approved', service_type: school });
        return send(req, res, 201, { ok: true, verify_id: row.verify_id, verify_token: token,
          nickname, school, status: 'approved', trial: trialInfo(row),
          school_corrected: cross.corrected, cross_confidence: cross.confidence,
          detail: (cross.corrected ? '你填的学校和邮箱域名对不上，已按邮箱强制核对为「' + school + '」。' : '') +
            '学校认证通过，已挂上 ' + school + '；新用户免费一星期已开通，5元新人券已到账' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/verify/apply') {
      if (rateLimited(req, 6, 'forum-verify-apply')) return send(req, res, 429, { ok: false, detail: '提交太频繁' });
      return readBody(req, res, 900000, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const nickname = clean(input.nickname, 24), school = canonicalSchool(clean(input.school, 60));
        const card = clean(input.card_no, 40).replace(/\s+/g, '');
        const note = clean(input.note, 300);
        if (!nickname) return send(req, res, 422, { ok: false, detail: '请填昵称' });
        if (reservedNickname(nickname)) return send(req, res, 422, { ok: false, detail: '昵称不能冒充官方，换一个吧' });
        if (!validSchoolName(school)) return send(req, res, 422, { ok: false, detail: '请填学校全称，例如 XX大学 / XX中学' });
        const cardErr = cardNoSane(card);
        if (cardErr) return send(req, res, 422, { ok: false, detail: cardErr });
        const idTypeA = IDENTITY[input.identity_type] ? input.identity_type : 'student_undergrad';
        if (IDENTITY[idTypeA].adminOnly)
          return send(req, res, 422, { ok: false, detail: IDENTITY[idTypeA].label + '只能由管理员授予，不能自助申请' });
        if (idTypeA === 'visitor')
          return send(req, res, 422, { ok: false, detail: '访客不用审核，走访客入口直接进' });
        const proofType = clean(input.proof_type, 20);
        if (!IDENTITY[idTypeA].proof.includes(proofType))
          return send(req, res, 422, { ok: false, detail: IDENTITY[idTypeA].label + '要用这些凭证：' + IDENTITY[idTypeA].proof.join('/') });
        if (!PROOF_TYPES.includes(proofType))
          return send(req, res, 422, { ok: false, detail: '选一种凭证：' + PROOF_TYPES.join('/') });
        const proof = parseProofImage(input.proof_image);
        if (!proof) return send(req, res, 422, { ok: false,
          detail: '凭证图不对：传学生证/校园卡等照片或截图（png/jpg/webp，压缩后500KB内），身份证号和人脸可以打码' });
        const cardHash = sha(school + '|' + card);
        const cardNoHash = sha('cardno|' + card);
        const rows = await forumAllRows();
        if (rows.some(r => r.type === 'forum_verify' && r.card_hash === cardHash && r.status !== 'rejected'))
          return send(req, res, 409, { ok: false, detail: '这个学号已经提交过认证了' });
        const cardOther = rows.find(r => r.type === 'forum_verify' && r.card_no_hash === cardNoHash
          && r.school !== school && r.status !== 'rejected');
        if (cardOther) return send(req, res, 409, { ok: false, cross_conflict: true,
          detail: '这个学号已经按「' + cardOther.school + '」提交过，不能再换成「' + school + '」。填错学校请联系客服处理。' });
        const imgOther = rows.find(r => r.type === 'forum_verify' && r.proof_hash === proof.hash &&
          (r.status !== 'rejected' || r.card_no_hash !== cardNoHash));
        if (imgOther) return send(req, res, 409, { ok: false, cross_conflict: true,
          detail: '这张凭证图已经被用过了，换一张你自己的凭证图再提交' });
        const rejectedCount = rows.filter(r => r.type === 'forum_verify' &&
          r.card_no_hash === cardNoHash && r.status === 'rejected').length;
        if (rejectedCount >= 5) return send(req, res, 429, { ok: false,
          detail: '这个学号被驳回多次，先联系客服核对再提交' });
        let sponsor = null;
        const sponsorIds = [...new Set([].concat(input.sponsor_ids || [], input.sponsor_id || [])
          .map(x => clean(x, 60)).filter(Boolean))].slice(0, 5);
        const sponsorId = sponsorIds[0] || '';
        if (sponsorId) {
          sponsor = rows.find(r => r.type === 'forum_verify' && r.verify_id === sponsorId && r.status === 'approved');
          if (!sponsor) return send(req, res, 422, { ok: false, detail: '担保人不存在或未认证，担保是可选的，可以不填' });
          if (sponsor.school !== school) return send(req, res, 422, { ok: false, cross_conflict: true,
            detail: '担保人是「' + sponsor.school + '」的，和你填的学校对不上' });
        }
        const probeA = await probeNetwork(req).catch(() => null);
        const netSchoolA = probeA && probeA.score >= 90 && probeA.suggested_school
          ? canonicalSchool(probeA.suggested_school) : null;
        const crossA = { signals: [{ k: 'claimed', school, w: 10 }]
            .concat(netSchoolA ? [{ k: 'campus_network', school: netSchoolA, w: 90 }] : []),
          conflicts: netSchoolA && netSchoolA !== school ? ['claimed_vs_campus_network'] : [],
          confidence: netSchoolA === school ? 80 : netSchoolA ? 20 : 40 };
        const sponsors = [];
        for (const sid of sponsorIds) {
          const sp = rows.find(r => r.type === 'forum_verify' && r.verify_id === sid && r.status === 'approved');
          if (!sp || sp.school !== school) return send(req, res, 422, { ok: false, cross_conflict: true,
            detail: '担保人里有人不存在、未认证或不是同校，担保可选，可以去掉再提交' });
          sponsors.push({ id: sp.verify_id, nickname: sp.nickname, school: sp.school,
            level: forumLevel(rows, sp.verify_id).level });
        }
        if (sponsors.length) { crossA.signals.push({ k: 'sponsor', school, w: Math.min(40, sponsors.length * 10) });
          crossA.confidence = Math.min(85, crossA.confidence + Math.min(20, sponsors.length * 5)); }
        const ocr = await ocrProof(input.proof_image, school, card.slice(-4));
        const { row, token } = await createVerification({ nickname, school, method: 'student_card',
          identity_type: idTypeA, sponsors,
          proof_phash: /^[a-f0-9]{16}$/.test(clean(input.proof_phash, 20)) ? clean(input.proof_phash, 20) : null,
          device_hash: /^[a-f0-9]{16,64}$/.test(clean(input.device_hash, 64)) ? clean(input.device_hash, 64) : null,
          email_kind: clean(input.email_kind, 20) || null,
          ocr_school_match: ocr ? ocr.school_match : null, ocr_tail_match: ocr ? ocr.tail_match : null,
          net_city: probeA ? probeA.city : null,
          card_hash: cardHash, card_no_hash: cardNoHash, card_last4: card.slice(-4), note,
          proof_type: proofType, proof_image: String(input.proof_image), proof_hash: proof.hash,
          proof_bytes: proof.bytes, claimed_school: school,
          sponsor_id: sponsor ? sponsor.verify_id : null,
          sponsor_nickname: sponsor ? sponsor.nickname : null,
          sponsor_school: sponsor ? sponsor.school : null,
          net_org: probeA ? probeA.org : null, net_asn: probeA ? probeA.asn : null,
          net_ptr: probeA ? probeA.ptr : null, net_score: probeA ? probeA.score : 0,
          cross_signals: crossA.signals, cross_conflicts: crossA.conflicts,
          cross_confidence: crossA.confidence, status: 'pending', lan_key: lanKey(req) });
        notify('forum_verify_pending', { order_id: row.verify_id, status: 'pending', service_type: school });
        return send(req, res, 201, { ok: true, verify_id: row.verify_id, verify_token: token,
          nickname, school, status: 'pending', cross_confidence: crossA.confidence,
          detail: crossA.conflicts.length ? '已提交凭证人工审核。提醒：当前校园网识别学校和你填的不一致，审核会重点核对。审核中只能浏览，通过后全开并领免费周。' : '已提交凭证人工审核，审核中只能浏览，通过后自动挂校名、全开并领免费周。' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/verify/status') {
      const idn = await forumIdentity(req, null);
      if (!idn) return send(req, res, 401, { ok: false, detail: '还没有学校认证' });
      await ensureTrial(idn);
      const sheetRows = await forumAllRows();
      return send(req, res, 200, { ok: true, verify_id: idn.verify_id, nickname: idn.nickname,
        school: idn.school, status: idn.status, method: idn.method, trial: trialInfo(idn),
        cross_confidence: idn.cross_confidence != null ? idn.cross_confidence : null,
        cross_signals: idn.cross_signals || [], cross_conflicts: idn.cross_conflicts || [],
        identity_type: identityOf(idn), identity_label: IDENTITY[identityOf(idn)].label,
        badge: identityBadge(idn), verify_expires_at: idn.verify_expires_at || null,
        verify_sheet: verifySheet(idn, sheetRows),
        detail: idn.status === 'approved' ? '已认证 ' + idn.school
          : idn.status === 'pending' ? '待核验：凭证人工审核中，只能浏览，通过后全开'
          : idn.status === 'frozen' ? '认证冻结复核中，请联系客服'
          : '未通过：' + (idn.reject_reason || '请补材料重新提交') });
    }
    if (req.method === 'GET' && path === '/api/admin/forum/verifications') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = (await forumAllRows()).filter(r => r.type === 'forum_verify')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const allRows = await forumAllRows();
      return send(req, res, 200, { ok: true, verifications: rows.map(r => ({
        verify_id: r.verify_id, nickname: r.nickname, school: r.school, method: r.method,
        edu_masked: r.edu_masked || null, edu_domain: r.edu_domain || null, card_last4: r.card_last4 || null, note: r.note || '',
        proof_type: r.proof_type || null, has_proof: Boolean(r.proof_image),
        proof_hash: r.proof_hash ? r.proof_hash.slice(0, 16) : null,
        sponsor_nickname: r.sponsor_nickname || null, sponsor_school: r.sponsor_school || null,
        checklist: ['凭证图学校名与自填学校一致', '凭证图学号尾号与填写尾' + (r.card_last4 || '----') + '一致',
          '姓名首字/照片无明显拼贴', '冲突信号已看'],
        cross_confidence: r.cross_confidence != null ? r.cross_confidence : null,
        cross_signals: r.cross_signals || [], cross_conflicts: r.cross_conflicts || [], claimed_school: r.claimed_school || null,
        identity_type: identityOf(r), identity_label: IDENTITY[identityOf(r)].label, badge: identityBadge(r),
        verify_sheet: verifySheet(r, allRows),
        status: r.status, createdAt: r.createdAt, reviewedAt: r.reviewedAt || null })) });
    }
    const mVerifyProof = path.match(/^\/api\/admin\/forum\/verifications\/([^/]+)\/proof$/);
    if (req.method === 'GET' && mVerifyProof) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const r = rows.find(x => x.type === 'forum_verify' && x.verify_id === decodeURIComponent(mVerifyProof[1]));
      if (!r || !r.proof_image) return send(req, res, 404, { ok: false, detail: '凭证图不存在或已删除' });
      return send(req, res, 200, { ok: true, proof_type: r.proof_type, proof_image: r.proof_image,
        school: r.school, card_last4: r.card_last4 || null });
    }
    const mVerifyReview = path.match(/^\/api\/admin\/forum\/verifications\/([^/]+)\/(approve|reject|freeze)$/);
    if (req.method === 'POST' && mVerifyReview) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      return readBody(req, res, 65536, async input => {
        const rows = await forumAllRows();
        const r = rows.find(x => x.type === 'forum_verify' && x.verify_id === decodeURIComponent(mVerifyReview[1]));
        if (!r) return send(req, res, 404, { ok: false, detail: '认证申请不存在' });
        if (mVerifyReview[2] === 'approve') { r.status = 'approved'; r.approved = true;
          if (input && ['ambassador','official'].includes(input.identity_type)) {
            r.identity_type = input.identity_type; r.method = 'admin_grant'; }
          else if (r.identity_pending && IDENTITY[r.identity_pending]) {
            r.identity_type = r.identity_pending; r.identity_pending = null;
            const ed = IDENTITY[r.identity_type].expiryDays;
            r.verify_expires_at = ed ? new Date(Date.now() + ed * 86400000).toISOString() : null; }
          if (!r.trial_granted && identityPerm(r, 'freeWeek')) { grantTrialDays(r, TRIAL_DAYS); grantWelcomeCoupon(r); r.trial_granted = true; } }
        else if (mVerifyReview[2] === 'freeze') { r.status = 'frozen'; r.approved = false;
          r.reject_reason = clean(input && input.reason, 200) || '被举报冒充学校，冻结复核'; }
        else { r.status = 'rejected'; r.approved = false; r.reject_reason = clean(input && input.reason, 200) || '资料无法核实'; }
        if (mVerifyReview[2] !== 'freeze' && r.proof_image) {
          delete r.proof_image; r.proof_deleted_at = now(); }
        r.reviewedAt = now(); r.reviewer = 'admin';
        await saveReview(r);
        return send(req, res, 200, { ok: true, verify_id: r.verify_id, status: r.status });
      });
    }
    /* ---- forum users / groups / dm ---- */
    if (req.method === 'GET' && path === '/api/forum/users') {
      const me = await forumIdentity(req, null);
      const rows = await forumAllRows();
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      let users = approvedUsers(rows).filter(r => !me || r.verify_id !== me.verify_id);
      if (q) users = users.filter(u => (u.nickname + ' ' + u.school).toLowerCase().includes(q));
      return send(req, res, 200, { ok: true, users: users
        .map(r => userCard(rows, r, me && me.status === 'approved' ? me : null))
        .filter(c => c.relation !== 'blocked').slice(0, 200) });
    }
    if (req.method === 'GET' && path === '/api/forum/groups') {
      const me = await forumIdentity(req, null);
      const rows = await forumAllRows();
      const groups = rows.filter(r => r.type === 'forum_group' && r.approved);
      const msgs = rows.filter(r => r.type === 'forum_group_msg' && r.approved);
      return send(req, res, 200, { ok: true, groups: groups
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map(g => ({ group_id: g.group_id, name: g.name, intro: g.intro || '', school: g.school,
          owner: g.nickname, member_count: (g.members || []).length,
          msg_count: msgs.filter(m => m.group_id === g.group_id).length,
          joined: Boolean(me && (g.members || []).includes(me.verify_id)), createdAt: g.createdAt })) });
    }
    if (req.method === 'POST' && path === '/api/forum/groups') {
      if (rateLimited(req, 6, 'forum-group')) return send(req, res, 429, { ok: false, detail: '建群太频繁' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        if (!identityPerm(idn, 'group')) return send(req, res, 403, { ok: false, detail: IDENTITY[identityOf(idn)].label + '不能建群' });
        const name = clean(input.name, 40), intro = clean(input.intro, 200);
        if (name.length < 2) return send(req, res, 422, { ok: false, detail: '群名至少2个字' });
        if (forumBad(name + intro)) return send(req, res, 422, { ok: false, detail: '内容含不允许发布的信息' });
        const gid = 'FG-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const g = { review_id: gid, group_id: gid, order_id: gid, type: 'forum_group', name, intro,
          nickname: idn.nickname, school: idn.school, author_id: idn.verify_id, verified: true,
          members: [idn.verify_id], rating: 0, approved: true, status: 'open', createdAt: now() };
        await saveReview(g);
        return send(req, res, 201, { ok: true, group: { group_id: gid, name, intro,
          school: idn.school, owner: idn.nickname, member_count: 1, joined: true } });
      });
    }
    const mGroup = path.match(/^\/api\/forum\/groups\/([^/]+)\/(join|messages)$/);
    if (mGroup && req.method === 'POST' && mGroup[2] === 'join') {
      return readBody(req, res, 65536, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumAllRows();
        const g = rows.find(r => r.type === 'forum_group' && r.group_id === decodeURIComponent(mGroup[1]) && r.approved);
        if (!g) return send(req, res, 404, { ok: false, detail: '群不存在' });
        g.members = g.members || [];
        if (!g.members.includes(idn.verify_id)) { g.members.push(idn.verify_id); await saveReview(g); }
        return send(req, res, 200, { ok: true, group_id: g.group_id, member_count: g.members.length, joined: true });
      });
    }
    if (mGroup && mGroup[2] === 'messages' && req.method === 'GET') {
      const idn = await requireVerified(req, res, null); if (!idn) return;
      const rows = await forumAllRows();
      const g = rows.find(r => r.type === 'forum_group' && r.group_id === decodeURIComponent(mGroup[1]) && r.approved);
      if (!g) return send(req, res, 404, { ok: false, detail: '群不存在' });
      if (!(g.members || []).includes(idn.verify_id))
        return send(req, res, 403, { ok: false, detail: '先加入这个群才能看消息' });
      const msgs = rows.filter(r => r.type === 'forum_group_msg' && r.group_id === g.group_id && r.approved)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(-200);
      return send(req, res, 200, { ok: true, group: { group_id: g.group_id, name: g.name,
        member_count: (g.members || []).length }, messages: msgs.map(forumMsgPublic) });
    }
    if (mGroup && mGroup[2] === 'messages' && req.method === 'POST') {
      if (rateLimited(req, 30, 'forum-group-msg')) return send(req, res, 429, { ok: false, detail: '发消息太频繁' });
      return readBody(req, res, 1200000, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const rows = await forumAllRows();
        const g = rows.find(r => r.type === 'forum_group' && r.group_id === decodeURIComponent(mGroup[1]) && r.approved);
        if (!g) return send(req, res, 404, { ok: false, detail: '群不存在' });
        if (!(g.members || []).includes(idn.verify_id))
          return send(req, res, 403, { ok: false, detail: '先加入这个群才能发消息' });
        const f = forumMsgFields(input, 2000);
        if (f.error) return send(req, res, 422, { ok: false, detail: f.error });
        const mid = 'FM-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const m = Object.assign({ review_id: mid, order_id: mid, type: 'forum_group_msg', group_id: g.group_id,
          nickname: idn.nickname, school: idn.school, author_id: idn.verify_id, verified: true,
          rating: 0, approved: true, status: 'open', createdAt: now() }, f);
        await saveReview(m);
        return send(req, res, 201, { ok: true, message: forumMsgPublic(m) });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/dm') {
      const idn = await requireVerified(req, res, null); if (!idn) return;
      const rows = await forumAllRows();
      const users = {}; rows.filter(r => r.type === 'forum_verify' && r.status === 'approved')
        .forEach(r => { users[r.verify_id] = r; });
      const byPeer = {};
      rows.filter(r => r.type === 'forum_dm' && r.approved &&
          (r.from_id === idn.verify_id || r.to_id === idn.verify_id))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .forEach(m => { const peer = m.from_id === idn.verify_id ? m.to_id : m.from_id;
          const c = byPeer[peer] = byPeer[peer] || { peer_id: peer, unread: 0 };
          c.last_text = m.sticker ? '[表情包]' : m.voice_data ? '[语音]' : (m.text || '').slice(0, 60);
          c.last_at = m.createdAt;
          if (m.to_id === idn.verify_id && !m.read) c.unread++; });
      return send(req, res, 200, { ok: true, conversations: Object.values(byPeer)
        .map(c => Object.assign(c, { nickname: users[c.peer_id] ? users[c.peer_id].nickname : '已注销',
          school: users[c.peer_id] ? users[c.peer_id].school : '' }))
        .sort((a, b) => String(b.last_at).localeCompare(String(a.last_at))) });
    }
    const mDm = path.match(/^\/api\/forum\/dm\/([^/]+)$/);
    if (mDm && req.method === 'GET') {
      const idn = await requireVerified(req, res, null); if (!idn) return;
      const peerId = decodeURIComponent(mDm[1]);
      const rows = await forumAllRows();
      const peer = rows.find(r => r.type === 'forum_verify' && r.verify_id === peerId && r.status === 'approved');
      if (!peer) return send(req, res, 404, { ok: false, detail: '对方不存在或未认证' });
      const msgs = rows.filter(r => r.type === 'forum_dm' && r.approved &&
          ((r.from_id === idn.verify_id && r.to_id === peerId) || (r.from_id === peerId && r.to_id === idn.verify_id)))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(-200);
      for (const m of msgs) if (m.to_id === idn.verify_id && !m.read) { m.read = true; await saveReview(m); }
      return send(req, res, 200, { ok: true, peer: { user_id: peer.verify_id, nickname: peer.nickname,
        school: peer.school }, messages: msgs.map(m => Object.assign(forumMsgPublic(m),
        { mine: m.from_id === idn.verify_id })) });
    }
    if (req.method === 'POST' && path === '/api/forum/dm') {
      if (rateLimited(req, 30, 'forum-dm')) return send(req, res, 429, { ok: false, detail: '发消息太频繁' });
      return readBody(req, res, 1200000, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        if (!identityPerm(idn, 'dm')) return send(req, res, 403, { ok: false, detail: IDENTITY[identityOf(idn)].label + '不能私聊' });
        const peerId = clean(input.to_id, 60);
        if (!peerId || peerId === idn.verify_id)
          return send(req, res, 422, { ok: false, detail: '不能私聊自己' });
        const rows = await forumAllRows();
        const peer = rows.find(r => r.type === 'forum_verify' && r.verify_id === peerId && r.status === 'approved');
        if (!peer) return send(req, res, 404, { ok: false, detail: '对方不存在或未认证' });
        if (isBlocked(rows, idn.verify_id, peerId))
          return send(req, res, 403, { ok: false, detail: '无法给对方发私聊' });
        const f = forumMsgFields(input, 2000);
        if (f.error) return send(req, res, 422, { ok: false, detail: f.error });
        const mid = 'FD-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const m = Object.assign({ review_id: mid, order_id: mid, type: 'forum_dm',
          from_id: idn.verify_id, to_id: peerId, nickname: idn.nickname, school: idn.school,
          author_id: idn.verify_id, verified: true, read: false,
          rating: 0, approved: true, status: 'open', createdAt: now() }, f);
        await saveReview(m);
        return send(req, res, 201, { ok: true, message: Object.assign(forumMsgPublic(m), { mine: true }) });
      });
    }

    /* ---- 交友: 好友/关注/发现/主页/动态 ---- */
    if (req.method === 'GET' && path === '/api/forum/friends') {
      const idn = await requireVerified(req, res, null); if (!idn) return;
      const rows = await forumAllRows();
      const card = id => { const u = userById(rows, id); return u ? userCard(rows, u, idn) : null; };
      const fr = rows.filter(r => r.type === 'forum_friend' &&
        (r.from_id === idn.verify_id || r.to_id === idn.verify_id));
      const withMsg = (r, other) => Object.assign(card(other) || { user_id: other, nickname: '已注销', school: '' },
        { request_message: r.message || '', requested_at: r.createdAt, updated_at: r.updatedAt || r.createdAt });
      const friends = fr.filter(r => r.status === 'accepted')
        .map(r => withMsg(r, r.from_id === idn.verify_id ? r.to_id : r.from_id)).filter(Boolean);
      const incoming = fr.filter(r => r.status === 'pending' && r.to_id === idn.verify_id)
        .map(r => withMsg(r, r.from_id));
      const outgoing = fr.filter(r => r.status === 'pending' && r.from_id === idn.verify_id)
        .map(r => withMsg(r, r.to_id));
      const blocked = rows.filter(r => r.type === 'forum_block' && r.active && r.from_id === idn.verify_id)
        .map(r => card(r.to_id)).filter(Boolean);
      const following = rows.filter(r => r.type === 'forum_follow' && r.active && r.from_id === idn.verify_id)
        .map(r => card(r.to_id)).filter(Boolean);
      const followers = rows.filter(r => r.type === 'forum_follow' && r.active && r.to_id === idn.verify_id)
        .map(r => card(r.from_id)).filter(Boolean);
      return send(req, res, 200, { ok: true, friends, incoming, outgoing, blocked, following, followers,
        counts: { friends: friends.length, incoming: incoming.length, outgoing: outgoing.length,
          blocked: blocked.length, following: following.length, followers: followers.length } });
    }
    if (req.method === 'POST' && path === '/api/forum/friends/request') {
      if (rateLimited(req, 20, 'forum-friend-req')) return send(req, res, 429, { ok: false, detail: '加好友太频繁，稍等一下' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        if (!identityPerm(idn, 'dm')) return send(req, res, 403, { ok: false, detail: IDENTITY[identityOf(idn)].label + '不能加好友' });
        const toId = clean(input.to_id, 60), message = clean(input.message, 120);
        if (!toId || toId === idn.verify_id) return send(req, res, 422, { ok: false, detail: '不能加自己为好友' });
        if (message && forumBad(message)) return send(req, res, 422, { ok: false, detail: '验证消息含不允许发布的信息' });
        const rows = await forumAllRows();
        const peer = userById(rows, toId);
        if (!peer) return send(req, res, 404, { ok: false, detail: '对方不存在或未认证' });
        if (isBlocked(rows, idn.verify_id, toId))
          return send(req, res, 403, { ok: false, detail: '无法向对方发送好友申请' });
        const policy = peer.friend_policy || 'everyone';
        if (policy === 'none') return send(req, res, 403, { ok: false, detail: '对方已关闭好友申请' });
        if (policy === 'same_school' && peer.school !== idn.school)
          return send(req, res, 403, { ok: false, detail: '对方只接受同校好友申请' });
        const today = rows.filter(r => r.type === 'forum_friend' && r.from_id === idn.verify_id &&
          String(r.createdAt || '').slice(0, 10) === now().slice(0, 10)).length;
        if (today >= 30) return send(req, res, 429, { ok: false, detail: '今天好友申请已达上限' });
        const exist = friendRow(rows, idn.verify_id, toId);
        if (exist && exist.status === 'accepted')
          return send(req, res, 200, { ok: true, relation: 'friend', detail: '你们已经是好友了' });
        if (exist && exist.status === 'pending' && exist.from_id === idn.verify_id)
          return send(req, res, 200, { ok: true, relation: 'outgoing', detail: '好友申请已发送，等对方通过' });
        if (exist && exist.status === 'pending' && exist.from_id === toId) {
          exist.status = 'accepted'; exist.updatedAt = now(); await saveReview(exist);
          await forumNotice(toId, idn, 'friend_accept', null, '通过了你的好友申请');
          return send(req, res, 200, { ok: true, relation: 'friend', detail: '对方也申请了你，已自动成为好友' });
        }
        const row = { review_id: friendPairId(idn.verify_id, toId),
          order_id: friendPairId(idn.verify_id, toId), type: 'forum_friend',
          from_id: idn.verify_id, to_id: toId, status: 'pending', message,
          rating: 0, approved: false, createdAt: now(), updatedAt: now() };
        await saveReview(row);
        await forumNotice(toId, idn, 'friend_request', null, message || '想加你为好友');
        return send(req, res, 201, { ok: true, relation: 'outgoing', detail: '好友申请已发送' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/friends/respond') {
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const fromId = clean(input.from_id, 60);
        const action = input.action === 'accept' ? 'accept' : input.action === 'reject' ? 'reject' : '';
        if (!fromId || !action) return send(req, res, 422, { ok: false, detail: '参数不对' });
        const rows = await forumAllRows();
        const row = friendRow(rows, idn.verify_id, fromId);
        if (!row || row.status !== 'pending' || row.to_id !== idn.verify_id)
          return send(req, res, 404, { ok: false, detail: '这条好友申请不存在或已处理' });
        row.status = action === 'accept' ? 'accepted' : 'rejected'; row.updatedAt = now();
        await saveReview(row);
        if (action === 'accept') await forumNotice(fromId, idn, 'friend_accept', null, '通过了你的好友申请，现在可以私聊了');
        return send(req, res, 200, { ok: true, relation: action === 'accept' ? 'friend' : 'none',
          detail: action === 'accept' ? '已成为好友' : '已拒绝好友申请' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/friends/remove') {
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const other = clean(input.user_id, 60);
        const rows = await forumAllRows();
        const row = other && friendRow(rows, idn.verify_id, other);
        if (!row || (row.status !== 'accepted' && row.status !== 'pending'))
          return send(req, res, 404, { ok: false, detail: '好友关系不存在' });
        row.status = 'removed'; row.updatedAt = now(); await saveReview(row);
        return send(req, res, 200, { ok: true, relation: 'none', detail: '已删除好友' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/friends/block') {
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const other = clean(input.user_id, 60);
        if (!other || other === idn.verify_id) return send(req, res, 422, { ok: false, detail: '不能拉黑自己' });
        const rows = await forumAllRows();
        if (!userById(rows, other)) return send(req, res, 404, { ok: false, detail: '对方不存在或未认证' });
        const id = blockId(idn.verify_id, other);
        const exist = rows.find(r => r.type === 'forum_block' && r.review_id === id);
        const active = exist ? !exist.active : true;
        await saveReview({ review_id: id, order_id: id, type: 'forum_block',
          from_id: idn.verify_id, to_id: other, active, rating: 0, approved: false,
          createdAt: exist ? exist.createdAt : now(), updatedAt: now() });
        if (active) { const f = friendRow(rows, idn.verify_id, other);
          if (f && f.status !== 'removed') { f.status = 'removed'; f.updatedAt = now(); await saveReview(f); } }
        return send(req, res, 200, { ok: true, blocked: active, detail: active ? '已拉黑，对方不能再加你或私聊你' : '已解除拉黑' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/follow') {
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const other = clean(input.user_id, 60);
        if (!other || other === idn.verify_id) return send(req, res, 422, { ok: false, detail: '不能关注自己' });
        const rows = await forumAllRows();
        const peer = userById(rows, other);
        if (!peer) return send(req, res, 404, { ok: false, detail: '对方不存在或未认证' });
        if (isBlocked(rows, idn.verify_id, other)) return send(req, res, 403, { ok: false, detail: '无法关注对方' });
        const id = followId(idn.verify_id, other);
        const exist = rows.find(r => r.type === 'forum_follow' && r.review_id === id);
        const active = exist ? !exist.active : true;
        await saveReview({ review_id: id, order_id: id, type: 'forum_follow',
          from_id: idn.verify_id, to_id: other, active, rating: 0, approved: false,
          createdAt: exist ? exist.createdAt : now(), updatedAt: now() });
        if (active) await forumNotice(other, idn, 'follow', null, '关注了你');
        const followers = rows.filter(r => r.type === 'forum_follow' && r.active && r.to_id === other).length + (active ? 1 : -1);
        return send(req, res, 200, { ok: true, following: active, followers: Math.max(0, followers),
          detail: active ? '已关注' : '已取消关注' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/discover') {
      const me = await forumIdentity(req, null);
      const rows = await forumAllRows();
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const school = clean(url.searchParams.get('school'), 60);
      let users = approvedUsers(rows).filter(u => !me || u.verify_id !== me.verify_id)
        .filter(u => identityOf(u) !== 'official' && identityOf(u) !== 'visitor');
      if (q) users = users.filter(u => (u.nickname + ' ' + u.school + ' ' + (u.bio || '') + ' ' +
        (u.profile_tags || []).join(' ')).toLowerCase().includes(q));
      if (school) users = users.filter(u => u.school === school);
      const cards = users.map(u => userCard(rows, u, me && me.status === 'approved' ? me : null))
        .filter(c => c.relation !== 'blocked')
        .sort((a, b) => (b.same_school - a.same_school) || (b.points - a.points) ||
          String(b.last_active_at).localeCompare(String(a.last_active_at)));
      return send(req, res, 200, { ok: true, users: cards.slice(0, 60), total: cards.length,
        same_school: cards.filter(c => c.same_school).length });
    }
    const mProfile = path.match(/^\/api\/forum\/profile\/([^/]+)$/);
    if (mProfile && req.method === 'GET') {
      const me = await forumIdentity(req, null);
      const rows = await forumAllRows();
      const u = userById(rows, decodeURIComponent(mProfile[1]));
      if (!u) return send(req, res, 404, { ok: false, detail: '用户不存在或未认证' });
      const card = userCard(rows, u, me && me.status === 'approved' ? me : null);
      const replyCount = pid => rows.filter(r => r.type === 'forum_reply' && r.post_id === pid && r.approved).length;
      const posts = rows.filter(r => r.type === 'forum_post' && r.author_id === u.verify_id &&
          r.approved && !r.anonymous && r.scope !== 'lan')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 20)
        .map(r => forumPublic(r, replyCount(r.post_id), true));
      const moments = rows.filter(r => r.type === 'forum_moment' && r.author_id === u.verify_id && r.approved)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 20)
        .map(r => momentPublic(r, me && me.verify_id));
      const resources = rows.filter(r => r.type === 'forum_resource' && r.author_id === u.verify_id && r.approved)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 10)
        .map(r => resourcePublic(r, me && me.status === 'approved' ? me : null));
      const lv = forumLevel(rows, u.verify_id);
      return send(req, res, 200, { ok: true, profile: Object.assign(card, {
        level_detail: lv, badges: forumBadges(rows, u).filter(b => b.got),
        friend_policy: u.friend_policy || 'everyone' }), posts, moments, resources });
    }
    if (req.method === 'POST' && path === '/api/forum/profile') {
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        if (input.bio !== undefined) idn.bio = clean(input.bio, 120);
        if (input.tags !== undefined) idn.profile_tags = (Array.isArray(input.tags) ? input.tags :
          String(input.tags).split(/[\s,，、]+/)).map(t => clean(t, 12)).filter(Boolean).slice(0, 6);
        if (input.friend_policy !== undefined)
          idn.friend_policy = ['everyone', 'same_school', 'none'].includes(input.friend_policy) ? input.friend_policy : 'everyone';
        if (forumBad((idn.bio || '') + (idn.profile_tags || []).join(' ')))
          return send(req, res, 422, { ok: false, detail: '简介或标签含不允许发布的信息' });
        idn.updatedAt = now(); await saveReview(idn);
        const rows = await forumAllRows();
        return send(req, res, 200, { ok: true, profile: userCard(rows, idn, idn),
          friend_policy: idn.friend_policy || 'everyone', detail: '个人主页已更新' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/feed') {
      const me = await forumIdentity(req, null);
      const rows = await forumAllRows();
      let scope = clean(url.searchParams.get('scope'), 20) || (me ? 'friends' : 'all');
      if (!['friends', 'following', 'all'].includes(scope)) scope = 'all';
      let authors = null;
      if (scope !== 'all') {
        if (!me || me.status !== 'approved')
          return send(req, res, 401, { ok: false, need_verify: true, detail: '先完成学校认证才能看好友动态' });
        authors = new Set([me.verify_id].concat(scope === 'friends' ? friendIdsOf(rows, me.verify_id) :
          rows.filter(r => r.type === 'forum_follow' && r.active && r.from_id === me.verify_id).map(r => r.to_id)));
      }
      const replyCount = pid => rows.filter(r => r.type === 'forum_reply' && r.post_id === pid && r.approved).length;
      const items = [];
      for (const r of rows) {
        if (!r.approved || r.anonymous || !r.author_id) continue;
        if (authors && !authors.has(r.author_id)) continue;
        if (r.type === 'forum_moment') items.push(Object.assign({ kind: 'moment' }, momentPublic(r, me && me.verify_id)));
        else if (r.type === 'forum_post' && r.scope !== 'lan')
          items.push(Object.assign({ kind: 'post' }, forumPublic(r, replyCount(r.post_id), true)));
        else if (r.type === 'forum_resource')
          items.push(Object.assign({ kind: 'resource', createdAt: r.createdAt },
            resourcePublic(r, me && me.status === 'approved' ? me : null),
            { author_id: r.author_id, nickname: r.nickname, school: r.school }));
      }
      items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return send(req, res, 200, { ok: true, scope, items: items.slice(0, 60), total: items.length });
    }
    if (req.method === 'POST' && path === '/api/forum/moments') {
      if (rateLimited(req, 12, 'forum-moment')) return send(req, res, 429, { ok: false, detail: '发动态太频繁' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const f = forumMsgFields({ text: clean(input.text, 500), sticker: input.sticker }, 500);
        if (f.error) return send(req, res, 422, { ok: false, detail: f.error });
        const mid = 'FMO-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const m = { review_id: mid, order_id: mid, type: 'forum_moment', text: f.text, sticker: f.sticker,
          nickname: idn.nickname, school: idn.school, author_id: idn.verify_id, verified: true,
          liked_by: [], rating: 0, approved: true, status: 'open', createdAt: now() };
        await saveReview(m);
        return send(req, res, 201, { ok: true, moment: momentPublic(m, idn.verify_id), detail: '动态已发布' });
      });
    }
    const mMomentLike = path.match(/^\/api\/forum\/moments\/([^/]+)\/like$/);
    if (mMomentLike && req.method === 'POST') {
      return readBody(req, res, 65536, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumAllRows();
        const m = rows.find(r => r.type === 'forum_moment' && r.review_id === decodeURIComponent(mMomentLike[1]) && r.approved);
        if (!m) return send(req, res, 404, { ok: false, detail: '动态不存在' });
        m.liked_by = m.liked_by || [];
        const i = m.liked_by.indexOf(idn.verify_id);
        if (i >= 0) m.liked_by.splice(i, 1); else m.liked_by.push(idn.verify_id);
        await saveReview(m);
        return send(req, res, 200, { ok: true, likes: m.liked_by.length, liked: i < 0 });
      });
    }
    /* ---- forum routes ---- */
    if (req.method === 'GET' && path === '/api/forum/me') {
      const rows = await forumRows();
      const lk = lanKey(req);
      const idn = await forumIdentity(req, null);
      return send(req, res, 200, { ok: true, lan_id: lk.slice(0, 6),
        lan_posts: rows.filter(r => r.type === 'forum_post' && r.scope === 'lan' && r.lan_key === lk && r.approved).length,
        verified: Boolean(idn && idn.status === 'approved'),
        verify_status: idn ? idn.status : null,
        nickname: idn ? idn.nickname : null, school: idn ? idn.school : null,
        user_id: idn ? idn.verify_id : null, stickers: Object.keys(FORUM_STICKERS),
        level: idn ? forumLevel(await forumAllRows(), idn.verify_id) : null,
        bookmarks: idn ? (idn.bookmarks || []) : [], follow_schools: idn ? (idn.follow_schools || []) : [],
        bio: idn ? (idn.bio || '') : '', profile_tags: idn ? (idn.profile_tags || []) : [],
        friend_policy: idn ? (idn.friend_policy || 'everyone') : 'everyone',
        friend_counts: idn ? await (async () => { const fr = await forumAllRows(); return {
          friends: friendIdsOf(fr, idn.verify_id).length,
          incoming: fr.filter(r => r.type === 'forum_friend' && r.status === 'pending' && r.to_id === idn.verify_id).length,
          followers: fr.filter(r => r.type === 'forum_follow' && r.active && r.to_id === idn.verify_id).length,
          following: fr.filter(r => r.type === 'forum_follow' && r.active && r.from_id === idn.verify_id).length }; })() : null,
        unread_notices: idn ? (await forumAllRows()).filter(r => r.type === 'forum_notice' && r.to_id === idn.verify_id && !r.read).length : 0,
        checkin: idn ? { today: (idn.checkins || []).includes(new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)),
          total: (idn.checkins || []).length } : null });
    }

    if (req.method === 'GET' && path === '/api/forum/school-profiles') {
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const rows = await forumAllRows();
      const tips = rows.filter(r => r.type === 'forum_school_tip' && r.approved);
      const by = {};
      for (const t of tips) { (by[t.school] = by[t.school] || []).push({ tip_id: t.review_id, cat: t.cat, text: t.text, nickname: t.nickname, createdAt: t.createdAt }); }
      const known = new Set(SCHOOL_PROFILES.map(p => p.school));
      const extra = [...new Set(tips.map(t => t.school).filter(x => !known.has(x)))].map(school => ({ school, city: '', intro: '本校同学正在补充简介，认证后可投稿。', study: '', food: '', play: '', tags: ['待补充'] }));
      let list = SCHOOL_PROFILES.concat(extra).map(p => Object.assign({}, p, { tips: (by[p.school] || []).slice(-20).reverse(), tip_count: (by[p.school] || []).length }));
      if (q) list = list.filter(p => JSON.stringify(p).toLowerCase().includes(q));
      return send(req, res, 200, { ok: true, profiles: list, total: list.length, cats: ['学习','吃喝','玩乐','简介','推荐'] });
    }
    if (req.method === 'POST' && path === '/api/forum/school-tips') {
      if (rateLimited(req, 10, 'school-tip')) return send(req, res, 429, { ok: false, detail: '投稿太快，稍等一下' });
      return readBody(req, res, 65536, async input => {
        const idn = await forumIdentity(req, input || {});
        if (!idn || idn.status !== 'approved') return send(req, res, 401, { ok: false, detail: '先完成学校认证再投稿本校情况' });
        const cat = ['学习','吃喝','玩乐','简介','推荐'].includes(input.cat) ? input.cat : '';
        const text = clean(input.text, 300);
        if (!cat || text.length < 4) return send(req, res, 422, { ok: false, detail: '选分类并写至少4个字' });
        const row = { type: 'forum_school_tip', review_id: 'tip_' + crypto.randomBytes(8).toString('hex'),
          school: idn.school, cat, text, nickname: idn.nickname, author_id: idn.verify_id,
          rating: 0, approved: true, status: 'open', createdAt: now() };
        row.order_id=row.review_id; await saveReview(row);
        return send(req, res, 200, { ok: true, school: idn.school, cat, detail: '已投稿到 ' + idn.school + ' 的' + cat + '栏' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/schools') {
      const rows = (await forumRows()).filter(r => r.approved && r.school);
      const by = {};
      for (const r of rows) { const s = by[r.school] = by[r.school] || { school: r.school, posts: 0, users: new Set() };
        if (r.type === 'forum_post') s.posts++; if (r.verified && r.author_id) s.users.add(r.author_id); else if (r.nickname) s.users.add(r.nickname); }
      const schools = Object.values(by).map(s => ({ school: s.school, posts: s.posts, users: s.users.size }))
        .sort((a, b) => b.posts - a.posts || b.users - a.users).slice(0, 100);
      return send(req, res, 200, { ok: true, schools });
    }
    if (req.method === 'GET' && path === '/api/forum/posts') {
      const scope = ['all', 'school', 'lan', 'campus'].includes(url.searchParams.get('scope')) ? url.searchParams.get('scope') : 'all';
      const school = clean(url.searchParams.get('school'), 60);
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      const rows = await forumRows();
      const replies = rows.filter(r => r.type === 'forum_reply' && r.approved);
      let posts;
      if (scope === 'campus' || scope === 'school') {
        const reader = await forumIdentity(req, null);
        if (reader && reader.status === 'approved' && !identityPerm(reader, 'campusRead'))
          return send(req, res, 403, { ok: false, detail: IDENTITY[identityOf(reader)].label + '不能进校内版块' });
        /* 校内合并: 同校帖 + 同校园网帖, 一个版块 */
        const lk = lanKey(req);
        posts = rows.filter(r => r.type === 'forum_post' && r.approved &&
          ((r.scope === 'school' && school && r.school === school) ||
           (r.scope === 'lan' && r.lan_key === lk)));
      } else {
        posts = rows.filter(r => r.type === 'forum_post' && r.approved && r.scope === scope);
        if (scope === 'lan') { const lk = lanKey(req); posts = posts.filter(r => r.lan_key === lk); }
        if (scope === 'all' && url.searchParams.get('author') !== 'me') {
          const allRows = await forumAllRows();
          posts = posts.concat(POST_SEED.map(x => { const c = seedPost(x.post_id); c.liked_by = seedLikes(allRows, x.post_id); return c; }));
        }
      }
      if (url.searchParams.get('author') === 'me') {
        const idn = await forumIdentity(req, null);
        posts = idn ? rows.filter(r => r.type === 'forum_post' && r.approved && r.author_id === idn.verify_id) : [];
      }
      if (q) posts = posts.filter(r => (r.title + ' ' + r.text + ' ' + r.school + ' ' + r.nickname + ' ' + (r.tags || []).join(' ')).toLowerCase().includes(q));
      const cat = clean(url.searchParams.get('category'), 20);
      if (cat) posts = posts.filter(r => (r.category || '交流') === cat);
      const sort = url.searchParams.get('sort') || 'new';
      const replyStat = new Map();
      for (const x of replies) { const st = replyStat.get(x.post_id) || { n: 0, last: '' };
        st.n++; if (String(x.createdAt) > st.last) st.last = x.createdAt; replyStat.set(x.post_id, st); }
      const rc = r => (replyStat.get(r.post_id) || {}).n || 0;
      if (sort === 'essence') posts = posts.filter(r => r.essence);
      posts.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
        (sort === 'hot' || sort === 'essence' ? forumHeat(b, rc(b)) - forumHeat(a, rc(a)) : 0) ||
        String(b.createdAt).localeCompare(String(a.createdAt)));
      const total = posts.length;
      return send(req, res, 200, { ok: true, scope, total, posts: posts.slice(offset, offset + limit)
        .map(r => { const st = replyStat.get(r.post_id);
          const p = forumPublic(r, st ? st.n : 0, true);
          p.last_reply_at = st ? st.last : r.createdAt;
          return p; }) });
    }
    if (req.method === 'POST' && path === '/api/forum/posts') {
      if (rateLimited(req, 6, 'forum-post')) return send(req, res, 429, { ok: false, detail: '发帖太频繁，请稍后再试' });
      return readBody(req, res, 1200000, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const nickname = idn.nickname, school = idn.school;
        const title = clean(input.title, 80);
        const scope = input.scope === 'campus' ? 'school' : (['all', 'school', 'lan'].includes(input.scope) ? input.scope : 'all');
        if ((scope === 'school' || scope === 'lan') && !identityPerm(idn, 'campusPost'))
          return send(req, res, 403, { ok: false, detail: IDENTITY[identityOf(idn)].label + '不能在校内版块发帖，只能在大论坛交流' });
        const category = ['交流', '学习', '校园', '求助', '活动', '闲聊', '考研保研', '就业实习', '二手', '失物招领', '拼车拼单', '社团', '树洞', '课程'].includes(input.category) ? input.category : '交流';
        if (title.length < 2) return send(req, res, 422, { ok: false, detail: '标题至少2个字' });
        if (forumBad(title)) return send(req, res, 422, { ok: false, detail: '内容含不允许发布的信息' });
        const f = forumMsgFields(input, 3000);
        if (f.error) return send(req, res, 422, { ok: false, detail: f.error });
        const pid = 'FP-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const email = await authUser(req);
        const prof = email ? await getProfile(email) : {};
        const r = Object.assign({ review_id: pid, author_avatar: prof.avatar && prof.avatar.startsWith('data:image/') ? prof.avatar : null, post_id: pid, order_id: pid, type: 'forum_post', scope, category,
          nickname, school, title, lan_key: lanKey(req), user_email: email || null,
          author_id: idn.verify_id, verified: true, identity_type: identityOf(idn), badge: identityBadge(idn),
          ad: identityOf(idn) === 'merchant', anonymous: Boolean(input.anonymous), views: 0, liked_by: [], pinned: false, essence: false,
          tags: (Array.isArray(input.tags) ? input.tags : []).map(t => clean(t, 16)).filter(Boolean).slice(0, 3), post_status: 'open', price: (category === '二手' && Number(input.price) > 0) ? Math.min(100000, Math.round(Number(input.price))) : null,
          rating: 0, approved: true, status: 'open', createdAt: now() }, f);
        const pollOpts = (Array.isArray(input.poll_options) ? input.poll_options : [])
          .map(o => clean(o, 40)).filter(Boolean).slice(0, 6);
        if (pollOpts.length === 1) return send(req, res, 422, { ok: false, detail: '投票至少2个选项' });
        if (pollOpts.length >= 2) r.poll = { options: pollOpts.map(t => ({ text: t, voters: [] })) };
        await saveReview(r);
        await forumMentions(title + ' ' + f.text, idn, pid);
        if (scope !== 'lan') { const allRows = await forumAllRows(); for (const u of allRows.filter(x => x.type === 'forum_verify' && x.status === 'approved' && (x.follow_schools || []).includes(school))) await forumNotice(u.verify_id, idn, 'follow_school', pid, '你关注的学校有新帖:' + title); }
        notify('forum_post', { order_id: pid, status: scope, service_type: school });
        return send(req, res, 201, { ok: true, post: forumPublic(r, 0) });
      });
    }
    const mForumPost = path.match(/^\/api\/forum\/posts\/([^/]+)(\/replies)?$/);
    if (mForumPost && req.method === 'GET' && !mForumPost[2]) {
      const pid = decodeURIComponent(mForumPost[1]);
      const rows = await forumRows();
      let post = rows.find(r => r.type === 'forum_post' && r.post_id === pid && r.approved);
      if (!post) { post = seedPost(pid); if (post) post.liked_by = seedLikes(await forumAllRows(), pid); }
      if (!post) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
      if (post.scope === 'lan' && post.lan_key !== lanKey(req))
        return send(req, res, 403, { ok: false, detail: '这是同网局域版块的帖子，只有同校园网能看' });
      const reps = rows.filter(r => r.type === 'forum_reply' && r.post_id === pid && r.approved)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      if (!post.seed) { post.views = (post.views || 0) + 1; saveReview(post).catch(() => {}); }
      return send(req, res, 200, { ok: true, post: forumPublic(post, reps.length),
        replies: reps.map(r => forumPublic(r, 0)) });
    }
    if (mForumPost && req.method === 'POST' && mForumPost[2]) {
      if (rateLimited(req, 12, 'forum-reply')) return send(req, res, 429, { ok: false, detail: '回复太频繁，请稍后再试' });
      const pid = decodeURIComponent(mForumPost[1]);
      return readBody(req, res, 1200000, async input => {
        if (!input || typeof input !== 'object' || input.hp) return send(req, res, 400, { ok: false, detail: 'invalid' });
        const idn = await requireVerified(req, res, input); if (!idn) return;
        const nickname = idn.nickname, school = idn.school;
        const f = forumMsgFields(input, 2000);
        if (f.error) return send(req, res, 422, { ok: false, detail: f.error });
        const rows = await forumRows();
        const post = rows.find(r => r.type === 'forum_post' && r.post_id === pid && r.approved) || seedPost(pid);
        if (!post) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
        if (post.scope === 'lan' && post.lan_key !== lanKey(req))
          return send(req, res, 403, { ok: false, detail: '同网局域版块只有同校园网能回复' });
        const rid = 'FR-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const rEmail = await authUser(req); const rProf = rEmail ? await getProfile(rEmail) : {};
        const r = Object.assign({ review_id: rid, author_avatar: rProf.avatar && rProf.avatar.startsWith('data:image/') ? rProf.avatar : null, post_id: pid, order_id: rid, type: 'forum_reply', scope: post.scope,
          nickname, school, title: '', lan_key: lanKey(req),
          author_id: idn.verify_id, verified: true,
          rating: 0, approved: true, status: 'open', createdAt: now() }, f);
        await saveReview(r);
        await forumNotice(post.author_id, idn, 'reply', pid, f.text || '回复了你的帖子');
        await forumMentions(f.text, idn, pid);
        return send(req, res, 201, { ok: true, reply: forumPublic(r, 0) });
      });
    }
    const mForumAct = path.match(/^\/api\/forum\/posts\/([^/]+)\/(like|bookmark|report)$/);
    if (mForumAct && req.method === 'POST') {
      if (rateLimited(req, 60, 'forum-act')) return send(req, res, 429, { ok: false, detail: '操作太频繁' });
      const pid = decodeURIComponent(mForumAct[1]), act = mForumAct[2];
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumAllRows();
        let target = rows.find(r => r.review_id === pid &&
          (r.type === 'forum_post' || r.type === 'forum_reply') && r.approved) ||
          rows.find(r => r.post_id === pid && r.type === 'forum_post' && r.approved);
        if (!target) target = seedPost(pid);
        if (!target) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
        if (target.seed && act === 'like') {
          let like = rows.find(r => r.type === 'forum_seed_like' && r.post_id === pid && r.author_id === idn.verify_id);
          if (!like) { const lid = 'FSL-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
            like = { review_id: lid, order_id: lid, type: 'forum_seed_like', post_id: pid, author_id: idn.verify_id,
              nickname: idn.nickname, school: idn.school, rating: 0, approved: true, status: 'open', createdAt: now() };
          } else like.approved = !like.approved;
          await saveReview(like);
          const likes = seedLikes(await forumAllRows(), pid).length;
          return send(req, res, 200, { ok: true, likes, liked: Boolean(like.approved) });
        }
        if (target.scope === 'lan' && target.lan_key !== lanKey(req))
          return send(req, res, 403, { ok: false, detail: '同网局域版块只有同校园网能操作' });
        if (act === 'like') {
          target.liked_by = target.liked_by || [];
          const i = target.liked_by.indexOf(idn.verify_id);
          if (i >= 0) target.liked_by.splice(i, 1); else target.liked_by.push(idn.verify_id);
          await saveReview(target);
          return send(req, res, 200, { ok: true, likes: target.liked_by.length, liked: i < 0 });
        }
        if (act === 'bookmark') {
          idn.bookmarks = idn.bookmarks || [];
          const i = idn.bookmarks.indexOf(target.post_id);
          if (i >= 0) idn.bookmarks.splice(i, 1); else idn.bookmarks.push(target.post_id);
          await saveReview(idn);
          return send(req, res, 200, { ok: true, bookmarked: i < 0, bookmarks: idn.bookmarks });
        }
        const dup = rows.some(r => r.type === 'forum_report' && r.post_id === target.post_id &&
          r.reporter_id === idn.verify_id && r.status === 'open');
        if (dup) return send(req, res, 200, { ok: true, detail: '已举报，管理员会处理' });
        const rid = 'FREP-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
        await saveReview({ review_id: rid, order_id: rid, type: 'forum_report', post_id: target.post_id,
          target_id: target.review_id, reporter_id: idn.verify_id, nickname: idn.nickname, school: idn.school,
          reason: clean((input || {}).reason, 40) || '违规内容', rating: 0, approved: false,
          status: 'open', createdAt: now() });
        const openReports = rows.filter(r => r.type === 'forum_report' && r.post_id === target.post_id && r.status === 'open').length + 1;
        let hidden = false;
        if (openReports >= 3 && target.type === 'forum_post' && !target.seed) {
          target.approved = false; target.status = 'hidden_by_reports'; await saveReview(target); hidden = true;
        }
        notify('forum_report', { order_id: target.post_id, status: String(openReports), service_type: target.school });
        return send(req, res, 201, { ok: true, reports: openReports, hidden, detail: '举报已收到，管理员会处理' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/activities') {
      const week = [
        { day: 1, name: '周一学习打卡', cat: '学习', desc: '晒本周计划,学完一课+3分' },
        { day: 2, name: '周二二手市集', cat: '二手', desc: '闲置上架,标价出售,卖出记得标已售' },
        { day: 3, name: '周三树洞夜话', cat: '树洞', desc: '匿名说说,友善回复' },
        { day: 4, name: '周四考研就业', cat: '考研保研', desc: '经验帖、实习信息互通' },
        { day: 5, name: '周五拼车拼单', cat: '拼车拼单', desc: '周末出行拼单,注意安全' },
        { day: 6, name: '周六社团活动', cat: '社团', desc: '社团招新与活动预告' },
        { day: 0, name: '周日资料分享', cat: '学习', desc: '分享资料+10分,被下载再+2' }];
      const today = new Date(Date.now() + 8 * 3600000).getUTCDay();
      return send(req, res, 200, { ok: true, today, activities: week.map(a => Object.assign({}, a, { is_today: a.day === today })) });
    }
    const mPostStatus = path.match(/^\/api\/forum\/posts\/([^/]+)\/status$/);
    if (mPostStatus && req.method === 'POST') {
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumRows();
        const post = rows.find(r => r.type === 'forum_post' && r.post_id === decodeURIComponent(mPostStatus[1]) && r.approved);
        if (!post) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
        if (post.author_id !== idn.verify_id) return send(req, res, 403, { ok: false, detail: '只有楼主能改状态' });
        const st = clean((input || {}).status, 20);
        if (!['open', 'sold', 'closed'].includes(st)) return send(req, res, 422, { ok: false, detail: '状态不对' });
        post.post_status = st; await saveReview(post);
        return send(req, res, 200, { ok: true, post_status: st });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/top10') {
      const rows = await forumRows();
      const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
      const cstDay = t => new Date(Date.parse(t || '') + 8 * 3600000).toISOString().slice(0, 10);
      const reps = rows.filter(r => r.type === 'forum_reply' && r.approved);
      const repsByPost = new Map();
      for (const x of reps) { const a = repsByPost.get(x.post_id); if (a) a.push(x); else repsByPost.set(x.post_id, [x]); }
      const seedRows = await forumAllRows();
      const posts = rows.filter(r => r.type === 'forum_post' && r.approved && r.scope !== 'lan')
        .concat(POST_SEED.map(x => { const c = seedPost(x.post_id); c.liked_by = seedLikes(seedRows, x.post_id); return c; }))
        .map(r => { const rs = repsByPost.get(r.post_id) || [];
          const uniq = new Set(rs.filter(x => cstDay(x.createdAt) === today).map(x => x.author_id || x.nickname)).size;
          return { r, score: uniq * 4 + rs.length + (r.liked_by || []).length * 2 + (cstDay(r.createdAt) === today ? 2 : 0), rc: rs.length }; })
        .sort((a, b) => b.score - a.score).slice(0, 10);
      return send(req, res, 200, { ok: true, date: today,
        posts: posts.map(x => Object.assign(forumPublic(x.r, x.rc, true), { top_score: x.score })) });
    }

    if (req.method === 'GET' && path === '/api/forum/leaderboards') {
      const rows = await forumAllRows();
      const me = await forumIdentity(req, {});
      const lb = leaderboardData(rows, me && me.status === 'approved' ? me.verify_id : null);
      let registered_users = null;
      try { registered_users = await registeredUserCount(); } catch (e) {}
      return send(req, res, 200, Object.assign({}, lb, { ok: true, registered_users,
        ranked_users: lb.total_users,
        total_users: Math.max(registered_users || 0, lb.total_users) }));
    }
    if (req.method === 'GET' && path === '/api/forum/activity') {
      const rows = await forumAllRows();
      const users = rows.filter(r => r.type === 'forum_verify' && r.status === 'approved');
      const free = freeWeekActive();
      let registered_users = null;
      try { registered_users = await registeredUserCount(); } catch (e) {}
      if (free) return send(req, res, 200, { ok: true, free_week: true,
        free_week_end: new Date(FREE_WEEK_END).toISOString(), payable_yuan: 0, due_amount: 0,
        name: '商城全部免费一星期 · 不用认证不用付款',
        trial_days: TRIAL_DAYS, coupon_yuan: 0, invite_extend_days: TRIAL_DAYS,
        registered_users, verified_users: users.length,
        trial_active_users: Math.max(registered_users || 0, users.length),
        active_users: Math.max(registered_users || 0, users.length),
        rule: '全部免费一星期至2027-01-05:全部服务和资料库全免费,应付0,不用认证不用付款;邀请好友双方得积分,同校更多' });
      return send(req, res, 200, { ok: true, free_week: false, payable_yuan: null,
        name: '新用户认证免费体验',
        trial_days: TRIAL_DAYS, coupon_yuan: TRIAL_COUPON_YUAN, invite_extend_days: TRIAL_DAYS,
        registered_users, verified_users: users.length,
        trial_active_users: users.filter(u => trialActive(u)).length,
        active_users: users.filter(u => trialActive(u)).length,
        rule: '新用户完成学校认证后免费体验' + TRIAL_DAYS + '天;邀请好友双方延长免费期并得积分,同校更多' });
    }
    if (req.method === 'GET' && path === '/api/forum/trial') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      await ensureTrial(idn);
      return send(req, res, 200, { ok: true, trial: trialInfo(idn) });
    }
    if (req.method === 'GET' && path === '/api/forum/invite') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      await ensureTrial(idn);
      if (!idn.invite_code) { idn.invite_code = 'BQ-' + crypto.randomBytes(4).toString('hex').toUpperCase(); await saveReview(idn); }
      return send(req, res, 200, { ok: true, invite_code: idn.invite_code,
        invite_count: idn.invite_count || 0, invited: Boolean(idn.invited_by), trial: trialInfo(idn),
        link: '/forum?invite=' + idn.invite_code,
        rule: '邀好友认证入驻:你的免费期+7天、你+20分,好友免费7天+10分,同校再各+10分;阶梯奖励邀满3人+10/5人+30/10人+50;每人只能被邀一次' });
    }
    if (req.method === 'POST' && path === '/api/forum/invite/redeem') {
      if (rateLimited(req, 10, 'forum-invite')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 16384, input => withPayLock(async () => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const code = clean((input || {}).code, 20).toUpperCase();
        if (idn.invited_by) return send(req, res, 422, { ok: false, detail: '你已经用过邀请码了' });
        const rows = await forumAllRows();
        const inviter = rows.find(r => r.type === 'forum_verify' && r.invite_code === code && r.status === 'approved');
        if (!inviter) return send(req, res, 422, { ok: false, detail: '邀请码不对' });
        if (inviter.verify_id === idn.verify_id) return send(req, res, 422, { ok: false, detail: '不能邀自己' });
        const sameSchool = inviter.school === idn.school;
        idn.invited_by = inviter.verify_id; idn.invite_bonus = (idn.invite_bonus || 0) + 10 + (sameSchool ? 10 : 0);
        inviter.invite_count = (inviter.invite_count || 0) + 1;
        const ladder = inviter.invite_count >= 10 ? 50 : inviter.invite_count >= 5 ? 30 : inviter.invite_count >= 3 ? 10 : 0;
        inviter.invite_bonus = (inviter.invite_bonus || 0) + 20 + (sameSchool ? 10 : 0) + ladder;
        await ensureTrial(idn);
        if (!inviter.trial_granted) { grantTrialDays(inviter, TRIAL_DAYS); grantWelcomeCoupon(inviter); inviter.trial_granted = true; }
        grantTrialDays(inviter, TRIAL_DAYS);
        await saveReview(idn); await saveReview(inviter);
        await forumNotice(inviter.verify_id, idn, 'invite', null, '用你的邀请码入驻了,你的免费期+7天');
        return send(req, res, 200, { ok: true, same_school: sameSchool, ladder_bonus: ladder,
          bonus: 10 + (sameSchool ? 10 : 0), trial: trialInfo(idn), inviter_trial_until: inviter.trial_until,
          detail: '邀请成功,积分已到账;邀请人免费期+7天,你也已开通免费一星期' });
      }));
    }
    if (req.method === 'POST' && path === '/api/forum/verify/visitor') {
      if (rateLimited(req, 10, 'forum-visitor')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 16384, async input => {
        const nickname = clean((input || {}).nickname, 24);
        if (!nickname || forumBad(nickname)) return send(req, res, 422, { ok: false, detail: '填个昵称' });
        if (/管理员|官方|宝库官方|客服|小黑|小墨|站长|admin/i.test(nickname))
          return send(req, res, 422, { ok: false, detail: '这个昵称不能用' });
        const { row, token } = await createVerification({ nickname, school: '', method: 'visitor',
          identity_type: 'visitor', status: 'approved', approved: true, reviewedAt: now() });
        return send(req, res, 201, { ok: true, verify_id: row.verify_id, verify_token: token,
          nickname, school: '', status: 'approved', identity_type: 'visitor', badge: '访客',
          detail: '访客身份已开通：可浏览大论坛和回复，不挂学校徽章；认证学校后全开' });
      });
    }
    if (req.method === 'POST' && path === '/api/forum/verify/identity-change') {
      if (rateLimited(req, 6, 'forum-idchange')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 900000, async input => {
        const idn = await forumIdentity(req, input || {});
        if (!idn) return send(req, res, 401, { ok: false, detail: '先登录认证身份' });
        const to = clean((input || {}).to, 30);
        if (!IDENTITY[to] || IDENTITY[to].adminOnly || to === 'visitor')
          return send(req, res, 422, { ok: false, detail: '这个身份不能自助变更' });
        const proofType = clean((input || {}).proof_type, 20);
        if (!IDENTITY[to].proof.includes(proofType))
          return send(req, res, 422, { ok: false, detail: IDENTITY[to].label + '要用这些凭证：' + IDENTITY[to].proof.join('/') });
        const proof = parseProofImage((input || {}).proof_image);
        if (!proof) return send(req, res, 422, { ok: false, detail: '凭证图不对，传 png/jpg/webp 压缩图' });
        const rows = await forumAllRows();
        if (rows.some(r => r.type === 'forum_verify' && r.proof_hash === proof.hash &&
            r.verify_id !== idn.verify_id && r.status !== 'rejected'))
          return send(req, res, 409, { ok: false, detail: '这张凭证图已经被用过了' });
        idn.identity_pending = to; idn.proof_type = proofType;
        idn.proof_image = String(input.proof_image); idn.proof_hash = proof.hash;
        idn.status = 'pending'; idn.approved = false;
        await saveReview(idn);
        return send(req, res, 200, { ok: true, identity_pending: to,
          detail: '身份变更已提交人工审核（毕业转校友等），审核中只能浏览，通过后按新身份全开' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/onboarding') {
      const idn = await forumIdentity(req, {});
      const rows = await forumAllRows();
      const steps = [
        { k:'verify', label:'完成身份认证', done: Boolean(idn && idn.status === 'approved') },
        { k:'checkin', label:'每日签到', done: Boolean(idn && (idn.checkins || []).length) },
        { k:'resource', label:'看一份资料', done: Boolean(idn && (idn.resource_unlocks || []).length) },
        { k:'post', label:'发第一帖', done: Boolean(idn && rows.some(r => r.type === 'forum_post' && r.author_id === idn.verify_id)) },
        { k:'invite', label:'邀请一位同学', done: Boolean(idn && (idn.invite_count || 0) > 0) }];
      return send(req, res, 200, { ok: true, steps,
        done: steps.filter(x => x.done).length, total: steps.length });
    }
    if (req.method === 'GET' && path === '/api/forum/school-heat') {
      const rows = await forumAllRows();
      const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
      const by = {};
      for (const r of rows) {
        if (r.type === 'forum_verify' && r.status === 'approved' && r.school) {
          by[r.school] = by[r.school] || { school: r.school, members: 0, posts: 0, today_active: new Set() };
          by[r.school].members++;
        }
        if (r.type === 'forum_post' && r.approved && r.school) {
          by[r.school] = by[r.school] || { school: r.school, members: 0, posts: 0, today_active: new Set() };
          by[r.school].posts++;
          if (String(r.createdAt || '').slice(0, 10) === today && r.author_id) by[r.school].today_active.add(r.author_id);
        }
      }
      const list = Object.values(by).map(x => ({ school: x.school, members: x.members,
        posts: x.posts, today_active: x.today_active.size,
        heat: x.members * 2 + x.posts + x.today_active.size * 5 }))
        .sort((a, b) => b.heat - a.heat).slice(0, 30);
      return send(req, res, 200, { ok: true, schools: list, note: '只聚合计数，不露个人' });
    }
    if (req.method === 'GET' && path === '/api/forum/resource-requests') {
      const rows = await forumRows();
      const want = rows.filter(r => r.type === 'forum_post' && r.approved &&
        /求资料|求.*(真题|笔记|课件|模板)/.test(r.title + r.text));
      return send(req, res, 200, { ok: true, total: want.length,
        requests: want.slice(0, 50).map(r => ({ post_id: r.post_id, title: r.title,
          school: r.school, category: r.category, createdAt: r.createdAt })) });
    }
    if (req.method === 'GET' && path === '/api/forum/faq') {
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const FAQ = [
        ['怎么认证学校', '校园邮箱验证码自动通过；没有校园邮箱/没连校园网，传学生证等凭证图人工审核；访客可直接进。'],
        ['免费一星期', '学生/准新生/教师/教职工认证通过自动开通7天：资料库积分资料免费解锁+5元新人券，邀请好友再续7天。'],
        ['积分怎么用', '签到发帖回复攒分，100分抵1元，兑换券下单报价时直接减价。每单限用一张积分券，抵扣不超过订单金额20%（向下取整到元），应付最低1元；券面额超过上限只抵上限，多余面额不找零不退分，建议选合适面额。'],
        ['下单多久交付', '下单后客服确认需求与报价，付款后按约定时间交付成品，订单页可看进度。'],
        ['退款', '未开始全额，看样不满意退70%，交付不合格按比例，投诉页提交小黑处理。'],
        ['商家能发帖吗', '商家营业执照审核后挂商家徽章，只能在大论坛发并带广告标识，不能进校内版块冒充学生。']];
      const hit = FAQ.filter(x => !q || (x[0] + x[1]).toLowerCase().includes(q));
      return send(req, res, 200, { ok: true, faq: hit.map(x => ({ q: x[0], a: x[1] })) });
    }
    if (req.method === 'GET' && path === '/api/admin/anti-cheat') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const users = rows.filter(r => r.type === 'forum_verify');
      const byDevice = {}, byProof = {};
      users.forEach(u => { if (u.device_hash) (byDevice[u.device_hash] = byDevice[u.device_hash] || []).push(u);
        if (u.proof_hash) (byProof[u.proof_hash] = byProof[u.proof_hash] || []).push(u); });
      return send(req, res, 200, { ok: true,
        device_reuse: Object.values(byDevice).filter(x => x.length > 1)
          .map(x => x.map(u => ({ verify_id: u.verify_id, school: u.school, status: u.status }))),
        proof_reuse: Object.values(byProof).filter(x => x.length > 1)
          .map(x => x.map(u => ({ verify_id: u.verify_id, school: u.school, status: u.status }))),
        frozen: users.filter(u => u.status === 'frozen').length,
        pending: users.filter(u => u.status === 'pending').length,
        reports: rows.filter(r => r.type === 'forum_report').length });
    }
    /* merge14: search/messages/faq/school-stats/risk/export */
    if (req.method === 'GET' && path === '/api/search') {
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const rows = await forumAllRows();
      const services = [['简历制作',20,'resume'],['翻译',20,'translation'],['论文成稿',25,'paper'],
        ['PPT制作',30,'ppt'],['平面设计',30,'poster'],['CAD制图',60,'cad'],['视频制作',60,'video'],
        ['电路/PCB制作',80,'pcb'],['网站制作',100,'website'],['3D建模',100,'3d'],['Unity制作',120,'unity'],['UE制作',150,'ue']]
        .filter(x => !q || x[0].toLowerCase().includes(q))
        .map(x => ({ kind: 'service', title: x[0], price: x[1], url: '/service-' + x[2] }));
      const posts = rows.filter(r => r.type === 'forum_post' && r.approved && (!r.scope || r.scope === 'all') && // defense: no lan/school titles in public search
        (!q || (r.title + r.text).toLowerCase().includes(q))).slice(0, 20)
        .map(r => ({ kind: 'post', title: r.title, school: r.school, url: '/forum' }));
      const seed = POST_SEED.filter(x => !q || (x.title + x.text).toLowerCase().includes(q))
        .map(x => ({ kind: 'post', title: x.title, school: '宝库官方', url: '/forum' }));
      const resources = rows.filter(r => r.type === 'forum_resource' && r.approved &&
        (!q || (r.title + (r.desc || '')).toLowerCase().includes(q))).slice(0, 20)
        .map(r => ({ kind: 'resource', title: r.title, quality: Math.min(100,
          40 + Math.min(30, (r.downloads || 0) * 2) + Math.min(30, (r.liked_by || []).length * 5)),
          downloads: r.downloads || 0, url: '/forum?view=resources' }));
      const schools = [...new Set(rows.filter(r => r.type === 'forum_verify' && r.school).map(r => r.school))]
        .filter(x => !q || x.toLowerCase().includes(q))
        .map(x => ({ kind: 'school', title: x, url: '/forum?view=schools' }));
      return send(req, res, 200, { ok: true, q,
        hot: ['简历','PPT','论文','考研','二手','失物招领','校园大使','资料'],
        results: [...services, ...seed, ...posts, ...resources, ...schools].slice(0, 60) });
    }
    if (req.method === 'GET' && path === '/api/faq') {
      const q = clean(url.searchParams.get('q'), 60);
      const all = [
        ['价格怎么算','起步价看服务页，提交后先报价，确认报价再付款。积分100分抵1元，每单最多抵订单20%。'],
        ['多久交付','下单写清截止时间，我们确认能不能赶上，赶不上提前说。'],
        ['能改几次','基础改1次、进阶改3次、精修改5次。'],
        ['退款','未开始全额退；看样不满意退70%；交付不合格按比例退。投诉页提交，小黑处理。'],
        ['怎么付款','报价后扫微信/支付宝商户码，按付款单金额付，金额对上自动发密钥解锁。'],
        ['学校认证','校园邮箱验码、校园网一键、或凭证人工审核，多方交叉核验。没有校园邮箱也能走凭证。'],
        ['免费一星期','学校认证通过自动免费7天资料库+5元新人券，邀请好友再续7天。'],
        ['积分怎么用','签到发帖回复攒分，100分抵1元兑换券，下单报价填券码减价。'],
        ['投诉','投诉页填订单号和情况，小黑处理，不给客服小墨。']];
      const hit = all.filter(x => !q || (x[0] + x[1]).includes(q));
      return send(req, res, 200, { ok: true, faq: (hit.length ? hit : all)
        .map(x => ({ q: x[0], a: x[1] })), fallback: '答不了转客服小墨或投诉小黑' });
    }
    if (req.method === 'GET' && path === '/api/forum/messages') {
      const idn = await forumIdentity(req, {});
      if (!idn) return send(req, res, 401, { ok: false, detail: '先认证' });
      const rows = await forumAllRows();
      const notices = rows.filter(r => r.type === 'forum_notice' && r.to_id === idn.verify_id);
      const dms = rows.filter(r => r.type === 'forum_dm' && r.to_id === idn.verify_id);
      return send(req, res, 200, { ok: true,
        unread: notices.filter(n => !n.read).length + dms.filter(n => !n.read).length,
        notices: notices.slice(-30).reverse(), dm_unread: dms.filter(n => !n.read).length,
        verify_status: idn.status, badge: identityBadge(idn) });
    }
    if (req.method === 'GET' && path === '/api/forum/school-stats') {
      const school = clean(url.searchParams.get('school'), 60);
      const rows = await forumAllRows();
      const users = rows.filter(r => r.type === 'forum_verify' && r.status === 'approved' &&
        (!school || r.school === school));
      return send(req, res, 200, { ok: true, school: school || '全部',
        members: users.length,
        ambassadors: users.filter(u => u.ambassador).length,
        posts: rows.filter(r => r.type === 'forum_post' && (!school || r.school === school)).length,
        resources: rows.filter(r => r.type === 'forum_resource' && r.approved &&
          (!school || r.school === school)).length });
    }
    if (req.method === 'GET' && path === '/api/admin/risk-daily') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const today = now().slice(0, 10);
      const t = rows.filter(r => String(r.createdAt || '').slice(0, 10) === today);
      return send(req, res, 200, { ok: true, date: today,
        new_verify: t.filter(r => r.type === 'forum_verify').length,
        pending_verify: rows.filter(r => r.type === 'forum_verify' && r.status === 'pending').length,
        reports: t.filter(r => r.type === 'forum_report').length,
        complaints: t.filter(r => r.type === 'complaint').length,
        login_fail_accounts: loginFails.size,
        frozen: rows.filter(r => r.type === 'forum_verify' && r.status === 'frozen').length });
    }
    if (req.method === 'GET' && path === '/api/admin/export-dashboard.csv') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const orders = await listOrders(() => true).catch(() => []);
      const lines = ['metric,value',
        'verified,' + rows.filter(r => r.type === 'forum_verify' && r.status === 'approved').length,
        'posts,' + rows.filter(r => r.type === 'forum_post').length,
        'orders,' + orders.length,
        'revenue_yuan,' + orders.reduce((n, o) => n + (Number(o.paid_amount) || 0), 0)];
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
      return res.end(lines.join('\n'));
    }
    if (req.method === 'POST' && path === '/api/track') {
      if (rateLimited(req, 120, 'track')) return send(req, res, 429, { ok: false, detail: 'too fast' });
      return readBody(req, res, 4096, async input => {
        const page = clean((input || {}).page, 40).replace(/[^a-z0-9_\/-]/gi, '') || 'home';
        const from = clean((input || {}).from, 40).replace(/[^a-z0-9_-]/gi, '') || 'direct';
        const day = now().slice(0, 10);
        const cur = trafficAgg.get(day) || { pages: {}, froms: {}, total: 0 };
        cur.pages[page] = (cur.pages[page] || 0) + 1;
        cur.froms[from] = (cur.froms[from] || 0) + 1;
        cur.total++;
        trafficAgg.set(day, cur);
        await recordVisitIp(req, page, from);
        return send(req, res, 200, { ok: true, ip_recorded: true });
      });
    }
    if (req.method === 'GET' && path === '/api/admin/visitors') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = (await listReviews(false).catch(() => []))
        .filter(r => r.type === 'visit_ip')
        .sort((a, b) => String(b.last_at || b.createdAt).localeCompare(String(a.last_at || a.createdAt)));
      return send(req, res, 200, { ok: true, count: rows.length,
        unique_ips: new Set(rows.map(r => r.ip)).size,
        visitors: rows.slice(0, 500).map(r => ({ ip: r.ip, day: r.day, count: r.count,
          pages: r.pages, froms: r.froms, email: r.email || null, ua: r.ua || null,
          referer: r.referer || null, first_at: r.first_at, last_at: r.last_at })) });
    }
    if (req.method === 'GET' && path === '/api/admin/dashboard') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const orders = await listOrders(() => true).catch(() => []);
      let regUsers = null, regTrend = null;
      if (USE_SB) {
        const u = await sbSelect('shop_users', 'select=email,created_at&limit=5000').catch(() => null);
        if (!u) { const au = await adminUsers().catch(() => null);
          if (au) { regUsers = au.length; regTrend = {};
            au.forEach(x => { const d = String(x.created_at || '').slice(0, 10);
              if (d) regTrend[d] = (regTrend[d] || 0) + 1; }); } }
        if (u) { regUsers = u.length;
          regTrend = {}; u.forEach(x => { const d = String(x.created_at || '').slice(0, 10);
            if (d) regTrend[d] = (regTrend[d] || 0) + 1; }); }
      } else { regUsers = mem.users.size; regTrend = {}; }
      if (!regUsers) { const floor = await registeredUserCount().catch(() => 0);
        if (floor) regUsers = floor; }
      const visitRows = (await listReviews(false).catch(() => []))
        .filter(r => r.type === 'visit_ip');
      const dayKey = d => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
      const trend = n => Array.from({ length: n }, (_, i) => {
        const d = dayKey(n - 1 - i);
        const cnt = (type, pred) => rows.filter(r => r.type === type &&
          String(r.createdAt || '').slice(0, 10) === d && (!pred || pred(r))).length;
        return { date: d, registered: (regTrend && regTrend[d]) || 0,
          verified: cnt('forum_verify', r => r.status === 'approved'),
          posts: cnt('forum_post'), replies: cnt('forum_reply'),
          orders: orders.filter(o => String(o.createdAt || '').slice(0, 10) === d).length,
          traffic: (trafficAgg.get(d) || {}).total || 0 };
      });
      const verify = rows.filter(r => r.type === 'forum_verify');
      const approved = verify.filter(r => r.status === 'approved');
      const by = (arr, f) => { const m = {}; arr.forEach(x => { const k = f(x) || 'unknown';
        m[k] = (m[k] || 0) + 1; }); return m; };
      const paidSt = ['deposit_paid','in_progress','preview','revising','accepted','balance_paid','unlocked','delivered'];
      const paid = orders.filter(o => paidSt.includes(o.status));
      const revenue = paid.reduce((n, o) => n + (Number(o.paid_amount) || 0), 0);
      const quotedAmt = orders.filter(o => o.quote_amount)
        .reduce((n, o) => n + (Number(o.quote_amount) || 0), 0);
      const couponOff = orders.reduce((n, o) => n + (Number(o.coupon_yuan) || 0), 0);
      const pointsLiab = approved.reduce((n, u) => n + forumLevel(rows, u.verify_id).points, 0);
      const earnPend = approved.reduce((n, u) => n + (u.earnings || [])
        .filter(e => e.status === 'pending').reduce((m, e) => m + (e.points || 0), 0), 0);
      const trafficDays = [...trafficAgg.entries()].sort().slice(-30)
        .map(([date, v]) => ({ date, total: v.total, pages: v.pages, froms: v.froms }));
      const trafficTotal = trafficDays.reduce((n, d) => n + d.total, 0);
      const funnel = { visits: trafficTotal, registered: regUsers,
        verified: approved.length,
        consulted: rows.filter(r => r.type === 'complaint').length + orders.length,
        ordered: orders.length, paid: paid.length };
      const rate = (a, b) => b ? Math.round(a / b * 1000) / 10 : null;
      return send(req, res, 200, { ok: true,
        note: '口径:真实到账=paid_amount合计,报价=quote_amount合计,分开不混;流量为聚合计数(重启清零,前端埋点后累积);注册趋势依赖shop_users.created_at',
        registered_users: regUsers, recent_users: await adminUsers().then(u => u.slice(0, 50)).catch(() => []),
        registered_today: (regTrend && regTrend[dayKey(0)]) || 0,
        trend7: trend(7), trend30: trend(30),
        verified: approved.length,
        pending_verify: verify.filter(r => r.status === 'pending').length,
        verify_rate_pct: regUsers ? rate(approved.length, regUsers) : null,
        identity_dist: by(approved, u => identityOf(u)),
        school_dist: by(approved.filter(u => u.school), u => u.school),
        traffic: { total: trafficTotal, days: trafficDays,
          unique_ips: new Set(visitRows.map(r => r.ip)).size,
          visitors_today: visitRows.filter(r => r.day === dayKey(0)).length,
          visit_records: visitRows.length }, 
        forum: { posts: rows.filter(r => r.type === 'forum_post' && r.approved).length,
          replies: rows.filter(r => r.type === 'forum_reply').length,
          checkins: approved.reduce((n, u) => n + (u.checkins || []).length, 0),
          resource_downloads: rows.filter(r => r.type === 'forum_resource')
            .reduce((n, r) => n + (r.downloads || 0), 0),
          invites: verify.filter(r => r.invited_by).length,
          ambassadors: approved.filter(u => u.ambassador).length },
        orders: { total: orders.length, quoted: orders.filter(o => o.status === 'quoted').length,
          paid: paid.length,
          delivered: orders.filter(o => ['delivered','unlocked','accepted'].includes(o.status)).length,
          refunded: orders.filter(o => o.status === 'refunded').length,
          cancelled: orders.filter(o => o.status === 'cancelled').length,
          revenue_yuan: Math.round(revenue * 100) / 100,
          quoted_yuan: Math.round(quotedAmt * 100) / 100,
          avg_order_yuan: paid.length ? Math.round(revenue / paid.length * 100) / 100 : 0,
          by_service: by(orders, o => o.service_type),
          coupon_off_yuan: couponOff, points_liability: pointsLiab,
          points_liability_yuan: Math.round(pointsLiab) / 100,
          earnings_pending_points: earnPend },
        funnel: { ...funnel, rates_pct: {
          visit_to_register: rate(funnel.registered || 0, funnel.visits),
          register_to_verify: rate(funnel.verified, funnel.registered || 0),
          verify_to_order: rate(funnel.ordered, funnel.verified),
          order_to_paid: rate(funnel.paid, funnel.ordered) } },
        alerts: { pending_verify: verify.filter(r => r.status === 'pending').length,
          reports: rows.filter(r => r.type === 'forum_report').length,
          complaints: rows.filter(r => r.type === 'complaint').length,
          frozen: verify.filter(r => r.status === 'frozen').length,
          login_fail_accounts: loginFails.size } });
    }

if (req.method === 'POST' && path === '/api/forum/ambassador/apply') {
      if (rateLimited(req, 6, 'amb-apply')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        if (!['student_undergrad','student_college','student_master','student_phd','teacher','staff'].includes(identityOf(idn)))
          return send(req, res, 403, { ok: false, detail: '只有已认证学生/教师能申请校园大使' });
        if (idn.ambassador) return send(req, res, 409, { ok: false, detail: '你已经是校园大使了' });
        const reason = clean((input || {}).reason, 500), resources = clean((input || {}).resources, 500);
        if (reason.length < 10) return send(req, res, 422, { ok: false, detail: '写清申请理由(至少10字):为什么想当大使、能带来什么' });
        const rows = await forumAllRows();
        if (rows.some(r => r.type === 'forum_ambassador_apply' && r.verify_id === idn.verify_id && r.status === 'pending'))
          return send(req, res, 409, { ok: false, detail: '申请审核中,不要重复提交' });
        const aid = 'FA-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        await saveReview({ review_id: aid, order_id: aid, type: 'forum_ambassador_apply',
          verify_id: idn.verify_id, nickname: idn.nickname, school: idn.school,
          identity_type: identityOf(idn), reason, resources,
          rating: 0, approved: false, status: 'pending', createdAt: now() });
        return send(req, res, 201, { ok: true, apply_id: aid, status: 'pending',
          detail: '大使申请已提交人工审核,通过后挂大使徽章并开通专属邀请归因' });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/ambassador/me') {
      const idn = await forumIdentity(req, {});
      if (!idn) return send(req, res, 401, { ok: false, detail: '先认证' });
      const rows = await forumAllRows();
      const granted = await settleAmbassadorRewards(idn, rows);
      await settleOrderEarnings(idn);
      if (!idn.invite_code && idn.ambassador) {
        idn.invite_code = 'BQ-' + crypto.randomBytes(4).toString('hex').toUpperCase();
        await saveReview(idn);
      }
      const apply = rows.filter(r => r.type === 'forum_ambassador_apply' && r.verify_id === idn.verify_id)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      return send(req, res, 200, { ok: true, ambassador: Boolean(idn.ambassador),
        apply_status: apply ? apply.status : null, badge: identityBadge(idn),
        invite_code: idn.invite_code || null,
        invite_link: idn.invite_code ? '/forum?invite=' + idn.invite_code : null,
        stats: idn.ambassador ? ambassadorStats(idn, rows) : null,
        earnings: earningsSummary(idn), rewards_granted_now: granted,
        materials: idn.ambassador ? {
          poster: '宝库校园论坛招募同校同学:认证挂校名、校内版块、资料库免费周。扫码/链接进:' + (idn.invite_code ? '/forum?invite=' + idn.invite_code : ''),
          share_card: '我是' + idn.school + '校园大使,邀你进宝库校内论坛,认证送免费一星期+5元券',
          script: '同学你好,' + idn.school + '在宝库开了校内论坛,认证后能看同校帖、下载资料,新人免费7天。用我的链接进:' + (idn.invite_code ? '/forum?invite=' + idn.invite_code : '') } : null });
    }
    if (req.method === 'POST' && path === '/api/forum/ambassador/quit') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      idn.ambassador = false; idn.ambassador_quit_at = now();
      await saveReview(idn);
      return send(req, res, 200, { ok: true, detail: '已退出校园大使,已攒积分保留' });
    }
    if (req.method === 'GET' && path === '/api/forum/ambassador/leaderboard') {
      const rows = await forumAllRows();
      const list = rows.filter(r => r.type === 'forum_verify' && r.ambassador && r.status === 'approved')
        .map(u => { const st = ambassadorStats(u, rows);
          return { nickname: u.nickname, school: u.school, level: st.level,
            verified: st.verified, active: st.active }; })
        .sort((a, b) => b.verified - a.verified).slice(0, 50);
      return send(req, res, 200, { ok: true, ambassadors: list, note: '只聚合邀请/活跃数' });
    }
    if (req.method === 'GET' && path === '/api/forum/earnings') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = await forumAllRows();
      await settleAmbassadorRewards(idn, rows);
      await settleOrderEarnings(idn);
      return send(req, res, 200, { ok: true, earnings: earningsSummary(idn),
        paths: ['校园大使邀请同学认证+活跃+30分/人', '资料被下载+2分/次',
          '最佳回复+15分', '活动组织与优质帖由管理员奖励积分'] });
    }
    if (req.method === 'GET' && path === '/api/admin/ambassadors') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      return send(req, res, 200, { ok: true,
        applies: rows.filter(r => r.type === 'forum_ambassador_apply')
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map(r => ({ apply_id: r.review_id, verify_id: r.verify_id, nickname: r.nickname,
            school: r.school, identity_type: r.identity_type, reason: r.reason,
            resources: r.resources, status: r.status, createdAt: r.createdAt })),
        ambassadors: rows.filter(r => r.type === 'forum_verify' && r.ambassador)
          .map(u => Object.assign({ verify_id: u.verify_id, nickname: u.nickname, school: u.school,
            status: u.status }, ambassadorStats(u, rows),
            { earnings_total: earningsSummary(u).total_points })) });
    }
    const mAmbReview = path.match(/^\/api\/admin\/ambassadors\/([^/]+)\/(approve|reject|revoke)$/);
    if (req.method === 'POST' && mAmbReview) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const app = rows.find(r => r.type === 'forum_ambassador_apply' &&
        r.review_id === decodeURIComponent(mAmbReview[1]));
      const targetId = app ? app.verify_id : decodeURIComponent(mAmbReview[1]);
      const user = rows.find(r => r.type === 'forum_verify' && r.verify_id === targetId);
      if (!user) return send(req, res, 404, { ok: false, detail: '用户不存在' });
      if (mAmbReview[2] === 'approve') {
        if (app) { app.status = 'approved'; app.approved = true; await saveReview(app); }
        user.ambassador = true; user.ambassador_since = now();
        if (!user.invite_code) user.invite_code = 'BQ-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      } else if (mAmbReview[2] === 'reject') {
        if (app) { app.status = 'rejected'; await saveReview(app); }
      } else { user.ambassador = false; user.ambassador_revoked_at = now(); }
      await saveReview(user);
      return send(req, res, 200, { ok: true, verify_id: user.verify_id,
        ambassador: Boolean(user.ambassador), badge: identityBadge(user) });
    }
    if (req.method === 'GET' && path === '/api/admin/earnings') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumAllRows();
      const users = rows.filter(r => r.type === 'forum_verify' && (r.earnings || []).length);
      return send(req, res, 200, { ok: true,
        ledger: users.map(u => ({ verify_id: u.verify_id, nickname: u.nickname, school: u.school,
          ambassador: Boolean(u.ambassador), summary: earningsSummary(u) })),
        totals: { users: users.length,
          pending_points: users.reduce((n, u) => n + earningsSummary(u).pending_points, 0),
          available_points: users.reduce((n, u) => n + earningsSummary(u).available_points, 0) } });
    }
    if (req.method === 'POST' && path === '/api/forum/checkin') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
      idn.checkins = idn.checkins || [];
      const already = idn.checkins.includes(today);
      if (!already) { idn.checkins.push(today); idn.checkins = idn.checkins.slice(-400); await saveReview(idn); }
      let streak = 0; const set = new Set(idn.checkins);
      for (let i = 0; ; i++) { const d = new Date(Date.now() + 8 * 3600000 - i * 86400000).toISOString().slice(0, 10);
        if (set.has(d)) streak++; else break; }
      return send(req, res, 200, { ok: true, already, today, streak, total: idn.checkins.length,
        level: forumLevel(await forumAllRows(), idn.verify_id) });
    }
    if (req.method === 'GET' && path === '/api/forum/bookmarks') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = await forumRows();
      const reps = rows.filter(r => r.type === 'forum_reply' && r.approved);
      const posts = rows.filter(r => r.type === 'forum_post' && r.approved && (idn.bookmarks || []).includes(r.post_id))
        .concat(POST_SEED.filter(x => (idn.bookmarks || []).includes(x.post_id)).map(x => seedPost(x.post_id)));
      return send(req, res, 200, { ok: true, posts: posts.map(r => forumPublic(r, reps.filter(x => x.post_id === r.post_id).length, true)) });
    }
    if (req.method === 'GET' && path === '/api/admin/forum/reports') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = (await forumAllRows()).filter(r => r.type === 'forum_report');
      return send(req, res, 200, { ok: true, reports: rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) });
    }
    const mForumPin = path.match(/^\/api\/admin\/forum\/([^/]+)\/(pin|essence)$/);
    if (req.method === 'POST' && mForumPin) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await forumRows();
      const r = rows.find(x => x.post_id === decodeURIComponent(mForumPin[1]) && x.type === 'forum_post');
      if (!r) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
      if (mForumPin[2] === 'pin') r.pinned = !r.pinned; else r.essence = !r.essence;
      await saveReview(r);
      return send(req, res, 200, { ok: true, pinned: Boolean(r.pinned), essence: Boolean(r.essence) });
    }
    const mForumHide = path.match(/^\/api\/admin\/forum\/([^/]+)\/hide$/);
    if (req.method === 'POST' && mForumHide) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await listReviews(false);
      const r = rows.find(x => x.review_id === decodeURIComponent(mForumHide[1]) &&
        String(x.type || '').startsWith('forum_') && x.type !== 'forum_verify');
      if (!r) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
      r.approved = false; r.status = 'hidden'; await saveReview(r);
      return send(req, res, 200, { ok: true });
    }

    if (req.method === 'GET' && path === '/api/forum/notices') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = (await forumAllRows()).filter(r => r.type === 'forum_notice' && r.to_id === idn.verify_id)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 100);
      return send(req, res, 200, { ok: true, unread: rows.filter(r => !r.read).length,
        notices: rows.map(r => ({ notice_id: r.review_id, kind: r.kind, nickname: r.nickname, school: r.school,
          post_id: r.post_id, text: r.text, read: Boolean(r.read), createdAt: r.createdAt })) });
    }
    if (req.method === 'POST' && path === '/api/forum/notices/read') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = (await forumAllRows()).filter(r => r.type === 'forum_notice' && r.to_id === idn.verify_id && !r.read);
      for (const r of rows) { r.read = true; await saveReview(r); }
      return send(req, res, 200, { ok: true, read: rows.length });
    }
    if (req.method === 'POST' && path === '/api/forum/follow-school') {
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const school = clean((input || {}).school, 60);
        if (!validSchoolName(school)) return send(req, res, 422, { ok: false, detail: '学校名不对' });
        idn.follow_schools = idn.follow_schools || [];
        const i = idn.follow_schools.indexOf(school);
        if (i >= 0) idn.follow_schools.splice(i, 1); else idn.follow_schools.push(school);
        await saveReview(idn);
        return send(req, res, 200, { ok: true, following: i < 0, follow_schools: idn.follow_schools });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/stickers') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = (await forumAllRows()).filter(r => r.type === 'forum_sticker' && r.author_id === idn.verify_id && r.approved)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return send(req, res, 200, { ok: true, stickers: rows.map(r => ({ sticker_id: r.review_id, name: r.name, image_data: r.image_data })) });
    }
    if (req.method === 'POST' && path === '/api/forum/stickers') {
      if (rateLimited(req, 20, 'forum-sticker-add')) return send(req, res, 429, { ok: false, detail: '太频繁' });
      return readBody(req, res, 900000, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const img = String((input || {}).image_data || '');
        if (img.length > 700000 || !/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(img))
          return send(req, res, 422, { ok: false, detail: '表情包图片格式不对或太大' });
        const mine = (await forumAllRows()).filter(r => r.type === 'forum_sticker' && r.author_id === idn.verify_id && r.approved);
        if (mine.length >= 30) return send(req, res, 422, { ok: false, detail: '自定义表情包最多30个，先删几个' });
        const sid = 'FS-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        await saveReview({ review_id: sid, order_id: sid, type: 'forum_sticker', author_id: idn.verify_id,
          nickname: idn.nickname, school: idn.school, name: clean((input || {}).name, 20) || '我的表情包',
          image_data: img, rating: 0, approved: true, status: 'open', createdAt: now() });
        return send(req, res, 201, { ok: true, sticker_id: sid });
      });
    }
    const mStickerDel = path.match(/^\/api\/forum\/stickers\/([^/]+)\/delete$/);
    if (req.method === 'POST' && mStickerDel) {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const rows = await forumAllRows();
      const r = rows.find(x => x.type === 'forum_sticker' && x.review_id === decodeURIComponent(mStickerDel[1]) && x.author_id === idn.verify_id);
      if (!r) return send(req, res, 404, { ok: false, detail: '表情包不存在' });
      r.approved = false; r.status = 'deleted'; await saveReview(r);
      return send(req, res, 200, { ok: true });
    }
    const mPollVote = path.match(/^\/api\/forum\/posts\/([^/]+)\/vote$/);
    if (req.method === 'POST' && mPollVote) {
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumRows();
        const post = rows.find(r => r.type === 'forum_post' && r.post_id === decodeURIComponent(mPollVote[1]) && r.approved && r.poll);
        if (!post) return send(req, res, 404, { ok: false, detail: '投票不存在' });
        if (post.scope === 'lan' && post.lan_key !== lanKey(req)) return send(req, res, 403, { ok: false, detail: '同网局域只有同校园网能投' });
        const idx = Number((input || {}).option);
        if (!Number.isInteger(idx) || idx < 0 || idx >= post.poll.options.length)
          return send(req, res, 422, { ok: false, detail: '选项不对' });
        let mine = -1;
        post.poll.options.forEach((o, i) => { o.voters = o.voters || [];
          const j = o.voters.indexOf(idn.verify_id); if (j >= 0) { mine = i; o.voters.splice(j, 1); } });
        if (mine !== idx) post.poll.options[idx].voters.push(idn.verify_id);
        await saveReview(post);
        return send(req, res, 200, { ok: true, poll: forumPublic(post, 0).poll, my_vote: mine === idx ? null : idx });
      });
    }
    const mBest = path.match(/^\/api\/forum\/posts\/([^/]+)\/best$/);
    if (req.method === 'POST' && mBest) {
      return readBody(req, res, 16384, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const rows = await forumRows();
        const post = rows.find(r => r.type === 'forum_post' && r.post_id === decodeURIComponent(mBest[1]) && r.approved);
        if (!post) return send(req, res, 404, { ok: false, detail: '帖子不存在' });
        if (post.author_id !== idn.verify_id) return send(req, res, 403, { ok: false, detail: '只有楼主能采纳最佳回复' });
        const reply = rows.find(r => r.type === 'forum_reply' && r.post_id === post.post_id &&
          r.review_id === clean((input || {}).reply_id, 80) && r.approved);
        if (!reply) return send(req, res, 404, { ok: false, detail: '回复不存在' });
        post.best_reply_id = post.best_reply_id === reply.review_id ? null : reply.review_id;
        await saveReview(post);
        if (post.best_reply_id) await forumNotice(reply.author_id, idn, 'best', post.post_id, '你的回复被采纳为最佳回复');
        return send(req, res, 200, { ok: true, best_reply_id: post.best_reply_id });
      });
    }

    if (req.method === 'GET' && path.startsWith('/api/forum/resource-file/')) {
      const name = decodeURIComponent(path.slice('/api/forum/resource-file/'.length));
      const body = RESOURCE_FILES[name];
      if (!body) return send(req, res, 404, { ok:false, detail:'资料不存在' });
      cors(req, res);
      const payload = Buffer.from(body);
      res.writeHead(200, { 'Content-Type':'text/markdown; charset=utf-8', 'Content-Length':payload.length, 'Cache-Control':'public, max-age=3600', 'X-Content-Type-Options':'nosniff', 'Content-Security-Policy':"default-src 'none'; sandbox" });
      return res.end(payload);
    }
    if (req.method === 'GET' && path === '/api/forum/resources') {
      const idn = await forumIdentity(req, {});
      const q = clean(url.searchParams.get('q'), 60).toLowerCase();
      const cat = clean(url.searchParams.get('cat'), 20);
      const sort = clean(url.searchParams.get('sort'), 10) || 'hot';
      const allRows = await forumAllRows();
      let rows = allRows.filter(r => r.type === 'forum_resource' && r.approved);
      const statMap = {}; allRows.filter(r => r.type === 'forum_resource_stat')
        .forEach(r => { statMap[r.resource_id] = new Set(r.downloaded_by || []); });
      let all = RESOURCE_SEED.map(r => Object.assign({}, r, { downloads: (statMap[r.resource_id] || new Set()).size }))
        .concat(rows.map(r => Object.assign({}, r, { downloads: new Set(r.downloaded_by || []).size })));
      if (cat) all = all.filter(r => r.cat === cat);
      if (q) all = all.filter(r => (r.title+' '+r.subject+' '+r.desc+' '+r.school+' '+r.nickname).toLowerCase().includes(q));
      all.sort((a,b) => sort === 'new' ? String(b.createdAt).localeCompare(String(a.createdAt))
        : ((b.downloads||0)*3+(b.liked_by||[]).length) - ((a.downloads||0)*3+(a.liked_by||[]).length));
      return send(req, res, 200, { ok:true, resources: all.slice(0,300).map(r => resourcePublic(r, idn && idn.status==='approved' ? idn : null)) });
    }
    if (req.method === 'POST' && path === '/api/forum/resources') {
      if (rateLimited(req, 6, 'forum-resource')) return send(req, res, 429, { ok:false, detail:'分享太频繁' });
      return readBody(req, res, 32768, async input => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        if (!identityPerm(idn, 'resourceShare')) return send(req, res, 403, { ok:false, detail: IDENTITY[identityOf(idn)].label + '不能分享资料' });
        const title = clean((input||{}).title, 80), cat = clean((input||{}).cat, 20) || '资料';
        const subject = clean((input||{}).subject, 40), desc = clean((input||{}).desc, 500);
        const link = clean((input||{}).link, 500);
        const cost = Math.max(0, Math.min(50, Math.round(Number((input||{}).cost) || 0)));
        if (title.length < 4 || !desc) return send(req, res, 422, { ok:false, detail:'标题和介绍写清楚' });
        if (!(/^(https:\/\/[^\s/]+\S*|\/(?![/\\])\S*)$/.test(link)) || /[\s\\]/.test(link))
          return send(req, res, 422, { ok:false, detail:'链接填 https 开头或站内路径' });
        if (forumBad(title+desc)) return send(req, res, 422, { ok:false, detail:'内容含不允许发布的信息' });
        const rid = 'FR-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
        const rEmail = await authUser(req); const rProf = rEmail ? await getProfile(rEmail) : {};
        const r = { review_id:rid, order_id:rid, resource_id:rid, type:'forum_resource', author_id:idn.verify_id,
          nickname:idn.nickname, school:idn.school, title, cat, subject, desc, link, cost,
          downloads:0, liked_by:[], rating:0, approved:true, status:'open', createdAt:now() };
        await saveReview(r);
        return send(req, res, 201, { ok:true, resource: resourcePublic(r, idn), detail:'资料已上架,+10积分,被下载再+2/次' });
      });
    }
    const mResAct = path.match(/^\/api\/forum\/resources\/([^/]+)\/(download|like)$/);
    if (mResAct && req.method === 'POST') {
      return readBody(req, res, 16384, async input => {
        // free-week: download without verification/points, same as resourcePublic already exposes link
        if (mResAct[2] === 'download' && freeWeekActive() && !(await forumIdentity(req, input || {}))) {
          const rid0 = decodeURIComponent(mResAct[1]);
          const seed0 = RESOURCE_SEED.find(r => r.resource_id === rid0);
          const rows0 = seed0 ? [] : await forumAllRows();
          const r0 = seed0 || rows0.find(x => x.type === 'forum_resource' && x.resource_id === rid0 && x.approved);
          if (!r0) return send(req, res, 404, { ok:false, detail:'资料不存在' });
          const link0 = String(r0.link || '').startsWith('/resources/')
            ? 'https://baoku-order-api.eurobase.dev/api/forum/resource-file/' + String(r0.link).slice(11) : r0.link;
          return send(req, res, 200, { ok:true, link:link0, charged:0, trial_free:true, free_week:true });
        }
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        if (mResAct[2] === 'download' && !freeWeekActive() && !identityPerm(idn, 'resourceDownload'))
          return send(req, res, 403, { ok:false, detail: IDENTITY[identityOf(idn)].label + '不能下载资料，认证学校身份后可用' });
        const rid = decodeURIComponent(mResAct[1]);
        const seed = RESOURCE_SEED.find(r => r.resource_id === rid);
        const rows = await forumAllRows();
        const r = seed || rows.find(x => x.type === 'forum_resource' && x.resource_id === rid && x.approved);
        if (!r) return send(req, res, 404, { ok:false, detail:'资料不存在' });
        if (mResAct[2] === 'like') {
          if (seed) return send(req, res, 200, { ok:true, likes:0, liked:false });
          r.liked_by = r.liked_by || [];
          const i = r.liked_by.indexOf(idn.verify_id);
          if (i >= 0) r.liked_by.splice(i,1); else r.liked_by.push(idn.verify_id);
          await saveReview(r);
          return send(req, res, 200, { ok:true, likes:r.liked_by.length, liked:i<0 });
        }
        await ensureTrial(idn);
        idn.resource_unlocks = idn.resource_unlocks || [];
        const own = r.author_id === idn.verify_id;
        let charged = 0; const trialFree = Boolean(r.cost && !own && (trialActive(idn) || freeWeekActive())); // free-week: no points
        if (r.cost && !own && !idn.resource_unlocks.includes(rid)) {
          if (trialFree) { idn.resource_unlocks.push(rid); }
          else {
            const w = forumWallet(rows, idn);
            if (w.balance < r.cost) return send(req, res, 422, { ok:false, detail:'积分不够,需要'+r.cost+'分,你有'+w.balance+'分,签到发帖攒分;新用户免费期内可免费解锁' });
            idn.points_spent = (idn.points_spent || 0) + r.cost; charged = r.cost;
            idn.resource_unlocks.push(rid);
          }
        }
        let seedDlCount=null;
        if (seed && !own) { const stId='stat_'+rid;
          let st=rows.find(x=>x.type==='forum_resource_stat'&&x.resource_id===rid);
          if(!st){ st={review_id:stId,order_id:stId,type:'forum_resource_stat',resource_id:rid,downloaded_by:[],approved:false,createdAt:now()}; }
          st.downloaded_by=st.downloaded_by||[];
          if(!st.downloaded_by.includes(idn.verify_id)){ st.downloaded_by.push(idn.verify_id); await saveReview(st); } seedDlCount=st.downloaded_by.length; }
        if (!seed && !own) { r.downloaded_by = r.downloaded_by || [];
          if (!r.downloaded_by.includes(idn.verify_id)) { r.downloaded_by.push(idn.verify_id);
            r.downloads = (r.downloads||0) + 1; await saveReview(r);
            const author = rows.find(x => x.type === 'forum_verify' && x.verify_id === r.author_id);
            if (author && author.status === 'approved') {
              const share = charged ? Math.round(charged * EARN_RULES.resource_unlock_share)
                : EARN_RULES.resource_download_points;
              if (share > 0) { earnEntry(author, charged ? 'resource_unlock_share' : 'resource_download',
                share, '资料被下载:' + r.title, 'available');
                author.invite_bonus = (author.invite_bonus || 0) + (charged ? share : 0);
                await saveReview(author); } } } }
        await saveReview(idn);
        return send(req, res, 200, { ok:true, link:r.link, charged, trial_free:trialFree, trial:trialInfo(idn), downloads:seedDlCount!==null?seedDlCount:new Set(r.downloaded_by||[]).size });
      });
    }
    if (req.method === 'GET' && path === '/api/forum/learn') {
      const idn = await forumIdentity(req, {});
      const done = idn && idn.status === 'approved' ? (idn.learn_done || []) : [];
      const day = Math.floor((Date.now() + 8*3600000) / 86400000);
      return send(req, res, 200, { ok:true, daily: LEARN_SEED[day % LEARN_SEED.length],
        lessons: LEARN_SEED.map(l => Object.assign({}, l, { done: done.includes(l.id), points:3 })),
        done_count: done.length, total: LEARN_SEED.length });
    }
    const mLearn = path.match(/^\/api\/forum\/learn\/([^/]+)\/done$/);
    if (mLearn && req.method === 'POST') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      const lesson = LEARN_SEED.find(l => l.id === decodeURIComponent(mLearn[1]));
      if (!lesson) return send(req, res, 404, { ok:false, detail:'课程不存在' });
      idn.learn_done = idn.learn_done || [];
      const already = idn.learn_done.includes(lesson.id);
      if (!already) { idn.learn_done.push(lesson.id); await saveReview(idn); }
      return send(req, res, 200, { ok:true, already, done_count:idn.learn_done.length,
        detail: already ? '这课学过了' : '学完+3积分' });
    }
    if (req.method === 'GET' && path === '/api/forum/levels') {
      return send(req, res, 200, { ok:true,
        levels: FORUM_LEVELS.map(t => ({ need:t[0], level:t[1], title:t[2], privileges:t[3] })),
        earn: FORUM_EARN.map(e => ({ action:e[0], points:e[1] })),
        rule:'100积分抵1元,兑换1/3/5/10元券,每单限用一张,抵扣不超过订单金额20%(向下取整到元),应付最低1元;券面额超过上限只抵上限,多余面额不找零不退分,建议选合适面额;报价时填券码直接减,有效期30天' });
    }
    if (req.method === 'GET' && path === '/api/forum/wallet') {
      const idn = await requireVerified(req, res, {}); if (!idn) return;
      await ensureTrial(idn);
      const rows = await forumAllRows();
      return send(req, res, 200, { ok:true, wallet: forumWallet(rows, idn), badges: forumBadges(rows, idn),
        checkin:{ total:(idn.checkins||[]).length } });
    }
    if (req.method === 'POST' && path === '/api/forum/redeem') {
      return readBody(req, res, 16384, input => withPayLock(async () => {
        const idn = await requireVerified(req, res, input || {}); if (!idn) return;
        const yuan = Number((input||{}).yuan);
        if (![1,3,5,10].includes(yuan)) return send(req, res, 422, { ok:false, detail:'只能兑换1/3/5/10元券' });
        const rows = await forumAllRows();
        const w = forumWallet(rows, idn);
        if (w.balance < yuan*100) return send(req, res, 422, { ok:false, detail:'积分不够,需要'+(yuan*100)+'分,你有'+w.balance+'分' });
        idn.points_spent = (idn.points_spent || 0) + yuan*100;
        const code = 'BK-' + crypto.randomBytes(6).toString('hex').toUpperCase();
        idn.coupons = idn.coupons || [];
        const coupon = { code, yuan, used:false, createdAt:now(),
          expires_at:new Date(Date.now()+30*86400000).toISOString() };
        idn.coupons.push(coupon);
        await saveReview(idn);
        return send(req, res, 201, { ok:true, coupon, balance: forumWallet(await forumAllRows(), idn).balance,
          detail:'兑换成功,下单报价时把券码发客服。每单限用一张,抵扣不超过订单20%(向下取整到元),应付最低1元,超额不找零不退分,建议选合适面额' });
      }));
    }
    if (req.method === 'POST' && path === '/api/complaints') {
      if (rateLimited(req, 10, 'complaint')) return send(req, res, 429, { ok: false, detail: '提交太频繁，请稍后再试' });
      return readBody(req, res, 65536, async input => {
        if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
        const contact = clean(input.contact, 200), text = clean(input.text, 2000);
        if (!contact || text.length < 5) return send(req, res, 422, { ok: false, detail: '请填联系方式，投诉内容至少5个字' });
        const cid = 'TS-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
        const c = { review_id: cid, complaint_id: cid, type: 'complaint', category: clean(input.type, 40),
          order_id: clean(input.order_id, 80), contact, text, want: clean(input.want, 40),
          rating: 0, approved: false, status: 'open', createdAt: now() };
        /* reuse shop_reviews storage; order_id column holds unique complaint id (unique index), real order in data */
        await saveReview(Object.assign({}, c, { order_id: cid, complaint_order_id: c.order_id }));
        notify('complaint_created', { order_id: c.order_id || cid, status: 'complaint', service_type: c.category });
        return send(req, res, 201, { ok: true, complaint_id: cid });
      });
    }
    if (req.method === 'GET' && path === '/api/admin/complaints') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await listReviews(false);
      return send(req, res, 200, { ok: true, complaints: rows.filter(r => r.type === 'complaint') });
    }
    if (req.method === 'GET' && path === '/api/admin/reviews') {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = (await listReviews(false)).filter(r => !r.type);
      return send(req, res, 200, { ok: true, reviews: rows });
    }
    const mReviewApprove = path.match(/^\/api\/admin\/reviews\/([^/]+)\/approve$/);
    if (req.method === 'POST' && mReviewApprove) {
      if (!isAdmin(req)) return denyAdmin(req, res);
      const rows = await listReviews(false);
      const r = rows.find(x => x.review_id === decodeURIComponent(mReviewApprove[1]));
      if (!r) return send(req, res, 404, { ok: false, detail: '评价不存在' });
      r.approved = true; await saveReview(r);
      return send(req, res, 200, { ok: true });
    }
    const mFileEarly = path.match(/^\/api\/orders\/([^/]+)\/files\/([^/]+)$/);
    if (req.method === 'GET' && mFileEarly) {
      const oid = decodeURIComponent(mFileEarly[1]);
      const o = await getOrder(oid);
      if (!o) return send(req, res, 404, { ok: false, detail: '订单不存在' });
      const f = await getFile(decodeURIComponent(mFileEarly[2]));
      if (!f || f.order_id !== oid) return send(req, res, 404, { ok: false, detail: '文件不存在' });
      const admin = isAdmin(req);
      if (!admin && !await canAccess(req, o, (req.headers['x-baoku-contact'] || url.searchParams.get('contact'))))
        return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
      if (f.kind === 'delivery' && !admin && !isFreeOrder(o) && o.status !== 'unlocked' && o.status !== 'delivered')
        return send(req, res, 403, { ok: false, detail: '付清尾款并用密钥解锁后才能下载交付文件' });
      return send(req, res, 200, { ok: true, name: f.name, mime: f.mime, data_base64: f.data_base64 });
    }
    /* order detail + actions */
    const m = path.match(/^\/api\/orders\/([^/]+)(?:\/([a-z-]+))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]), action = m[2] || '';
      /* admin-action-early-guard: quote/paid/status 先验管理员再查订单 */
      if (req.method === 'POST' && ['quote', 'paid', 'status'].includes(action) && !isAdmin(req))
        return denyAdmin(req, res);
      const o = await getOrder(id);
      if (!o) return send(req, res, 404, { ok: false, detail: '订单不存在' });
      if (!(freeWeekActive() && o.status === 'quoted')) await closeExpiredOrders([o]);
      if (req.method === 'GET' && !action && ['pending_clarify','quoted'].includes(o.status))
        await withPayLock(async () => { await refreshOrder(o, id); await autoQuoteOrder(o); });
      if (req.method === 'GET' && !action) {
        if (!await canAccess(req, o, (req.headers['x-baoku-contact'] || url.searchParams.get('contact'))))
          return send(req, res, 200, { ok: true, order_id: o.order_id, status: o.status,
            status_label: LABELS[o.status] || o.status });
        const files = await listFiles(id);
        const ord = publicOrder(o, isAdmin(req));
        if (o.key_enc && !o.key_used) ord.delivery_key = decryptKey(o.key_enc);
        return send(req, res, 200, { ok: true, order: ord,
          files: files.map(f => ({ file_id: f.file_id, name: f.name, kind: f.kind, size: f.size, at: f.createdAt })) });
      }
      if (req.method === 'POST' && action === 'quote') {
        if (!isAdmin(req)) return denyAdmin(req, res);
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          if (freeWeekActive() && !['cancelled','refunded','unlocked','delivered'].includes(o.status)) {
            if (['pending_clarify','quoted'].includes(o.status)) await autoQuoteOrder(o);
            else { o.balance_amount = 0; o.free_week = true; await saveOrder(o); }
            return send(req, res, 200, { ok: true, free_week: true, due_amount: 0,
              detail: '全部免费一星期:应付0,不用付款', order: publicOrder(o, true) });
          }
          let amount = Math.round(Number(input.amount) * 100) / 100;
          if (!(amount > 0 && amount <= 100000) ||
              Math.abs(Number(input.amount) * 100 - Math.round(Number(input.amount) * 100)) >= 0.001)
            return send(req, res, 422, { ok: false, detail: '金额不对' });
          let couponApplied = null;
          const couponCode = clean(input.coupon_code, 40).toUpperCase();
          if (couponCode) {
            const rows = await forumAllRows();
            const owner = rows.find(r => r.type === 'forum_verify' && (r.coupons || []).some(c => c.code === couponCode));
            const coupon = owner && owner.coupons.find(c => c.code === couponCode);
            if (!coupon || coupon.used || Date.parse(coupon.expires_at) < Date.now())
              return send(req, res, 422, { ok: false, detail: '积分券无效或已用或过期' });
            /* 保毛利: 单张券, 抵扣<=订单20%向下取整到元, 应付最低1元, 超额不找零不退分 */
            const capYuan = Math.floor(amount * 0.2);
            const appliedYuan = Math.min(coupon.yuan, capYuan, Math.max(0, Math.floor(amount - 1)));
            if (appliedYuan <= 0)
              return send(req, res, 422, { ok: false, detail: '这单金额太小,积分券抵扣上限为0元(不超过订单20%),券未使用,请留到金额更大的订单' });
            amount = Math.max(1, Math.round((amount - appliedYuan) * 100) / 100);
            coupon.used = true; coupon.used_order = id; coupon.used_at = now();
            coupon.applied_yuan = appliedYuan; coupon.cap_yuan = capYuan;
            await saveReview(owner);
            couponApplied = { code: coupon.code, yuan: coupon.yuan, applied_yuan: appliedYuan, cap_yuan: capYuan };
          }
          const stage = clean(input.stage, 20) || 'deposit';
          if (!['deposit', 'balance'].includes(stage))
            return send(req, res, 422, { ok: false, detail: '报价阶段不对' });
          if (['cancelled', 'refunded', 'unlocked', 'delivered'].includes(o.status))
            return send(req, res, 409, { ok: false, detail: '这单状态不能再报价：' + o.status });
          const t = Date.now();
          const allOrders = await listOrders(); await closeExpiredOrders(allOrders);
          const usedPay = new Set(allOrders.filter(x => x.order_id !== id && slotReserved(x,t))
            .map(x => Math.round(x.pay_amount * 100)));
          let tail = 1;
          while (tail <= 99 && usedPay.has(Math.round(amount * 100) + tail)) tail++;
          if (tail > 99) return send(req, res, 503, { ok: false, detail: '同金额尾数槽位已满(含10分钟冷却),请稍后再报价', retry_after: 600 });
          o.original_amount = amount; o.quote_amount = amount; o.tail = tail; o.pay_status='unpaid'; o.version=(o.version||1)+1;
          o.auto_quote = false; // 人工报价覆盖自动报价, 同步阶段金额防定金/尾款残留旧值
          if (stage === 'deposit') { o.deposit_amount = amount; o.balance_amount = null; }
          else o.balance_amount = amount;
          o.pay_amount = Math.round((amount + tail / 100) * 100) / 100;
          o.pay_stage = stage;
          o.pay_expires_at = new Date(Date.now() + (Number(process.env.PAY_EXPIRE_MS)||600000)).toISOString();
          o.status = 'quoted'; o.pay_sig = paySig(o);
          /* New stage unpaid: previous stage key must not unlock or block re-issue. */
          delete o.key_hash; delete o.key_enc; o.key_used = false; delete o.key_stage; delete o.notify_id; delete o.slot_cooldown_until;
          event(o, 'quoted', '报价 ' + amount + '，应付 ' + o.pay_amount + (couponApplied ? '，积分券抵' + couponApplied.applied_yuan + '元(面额' + couponApplied.yuan + '元,上限' + couponApplied.cap_yuan + '元)' : ''));
          await saveOrder(o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false), coupon: couponApplied,
            pay_url_params: '?order=' + o.order_id + '&amount=' + o.pay_amount + '&tail=' + tail +
              (o.pay_sig ? '&sig=' + o.pay_sig : '') + '&exp=' + Date.parse(o.pay_expires_at) + '#paykey' });
        }));
      }
      if (req.method === 'POST' && action === 'paid') {
        if (!isAdmin(req)) return denyAdmin(req, res);
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          const amount = Number(input.amount);
          if (o.status !== 'quoted' && o.status !== 'pay_expired')
            return send(req, res, 409, { ok: false, detail: '这单不在待付款状态：' + o.status });
          if (o.status === 'pay_expired') { o.late_paid = true; o.late_paid_at = now();
            event(o, 'late_paid_manual', '管理员迟付认单'); }
          if (!o.pay_amount || Math.abs(amount - o.pay_amount) >= 0.001) { o.pay_status='amount_mismatch';
            await reconQueue('amount_mismatch',{order_id:id,amount,expected:o.pay_amount}); await saveOrder(o);
            return send(req, res, 422, { ok: false, detail: '到账金额与应付分毫不差才发密钥，应付 ' + o.pay_amount + ',已进对账队列' }); }
          if (o.key_hash) return send(req, res, 409, { ok: false, detail: '密钥已发过，不重复发' });
          const key = await issueKey(o, amount, clean(input.channel, 20) || 'wechat', null);
          return send(req, res, 200, { ok: true, key, order: publicOrder(o, false) });
        }));
      }
      if (req.method === 'POST' && action === 'redeem') {
        if (rateLimited(req, 30, 'redeem')) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请稍后再试' });
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          const key = clean(input.key, 40).toUpperCase();
          if (['pending_clarify', 'quoted', 'cancelled', 'refunded'].includes(o.status))
            return send(req, res, 422, { ok: false, detail: '这单当前阶段还没到账，不能解锁' });
          if (!/^KEY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(key))
            return send(req, res, 422, { ok: false, detail: '密钥格式不对' });
          if (!o.key_hash) return send(req, res, 422, { ok: false, detail: '这单还没发密钥，到账核对后才发' });
          if (o.key_used) return send(req, res, 422, { ok: false, detail: '密钥已用过' });
          if (!safeEq(sha(key), o.key_hash)) return send(req, res, 422, { ok: false, detail: '密钥不对' });
          o.key_used = true; o.status = 'unlocked';
          event(o, 'unlocked', '密钥解锁交付');
          await saveOrder(o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false) });
        }));
      }
      if (req.method === 'POST' && action === 'status') {
        if (!isAdmin(req)) return denyAdmin(req, res);
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          const st = clean(input.status, 30);
          if (!LABELS[st]) return send(req, res, 422, { ok: false, detail: '状态不对' });
          o.status = st; event(o, st, clean(input.note, 300));
          await saveOrder(o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false) });
        }));
      }
      if (req.method === 'POST' && (action === 'accept' || action === 'revise')) {
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          if (!await canAccess(req, o, input.contact))
            return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
          if (action === 'accept' && o.status !== 'preview')
            return send(req, res, 409, { ok: false, detail: '待验收时才能确认验收，当前状态：' + (LABELS[o.status] || o.status) });
          if (action === 'revise' && !['preview', 'accepted'].includes(o.status))
            return send(req, res, 409, { ok: false, detail: '待验收或已验收时才能提修改，当前状态：' + (LABELS[o.status] || o.status) });
          if (action === 'revise' && !clean(input.note, 1000))
            return send(req, res, 422, { ok: false, detail: '请填写修改意见再提交' });
          o.status = action === 'accept' ? 'accepted' : 'revising';
          event(o, o.status, clean(input.note, 1000));
          await saveOrder(o); notify('order_' + o.status, o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false) });
        }));
      }
      if (req.method === 'POST' && action === 'files') {
        if (rateLimited(req, 30, 'order-file-upload')) // defense: upload abuse / storage fill
          return send(req, res, 429, { ok: false, detail: '上传太频繁，请稍后再试' });
        return readBody(req, res, MAX_FILE * 1.4 + 65536, async input => {
          if (!input || input === '__too_large__')
            return send(req, res, 413, { ok: false, detail: '文件太大，单个不超过3MB，大文件拆分或压缩' });
          const admin = isAdmin(req);
          if (!admin && !await canAccess(req, o, input.contact))
            return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
          const kind = clean(input.kind, 20);
          if (!['material', 'preview', 'delivery'].includes(kind))
            return send(req, res, 422, { ok: false, detail: '文件类型不对' });
          if (!admin && kind !== 'material')
            return send(req, res, 403, { ok: false, detail: '客户只能传资料原件' });
          if (!admin && (await listFiles(id)).length >= 30) // defense: per-order file cap
            return send(req, res, 422, { ok: false, detail: '这单文件已达30个上限，请压缩合并后再传或联系客服' });
          const b64 = String(input.data_base64 || '');
          if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64))
            return send(req, res, 422, { ok: false, detail: '文件数据不对，请重新选择文件' });
          const size = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
          if (!size || size > MAX_FILE) return send(req, res, 422, { ok: false, detail: '文件为空或超过3MB' });
          const name = clean(input.name, 160).replace(/[\\/]/g, '_').replace(/^\.+/, '') || 'file';
          if (/\.(exe|bat|cmd|sh|ps1|vbs|jar|apk|msi|dll|com|scr|js|mjs|cjs|html|htm|xhtml|svg|php|jsp|asp|aspx)$/i.test(name))
            return send(req, res, 422, { ok: false, detail: '这类文件不收，请压缩后传' });
          const rawMime = clean(input.mime, 80).toLowerCase();
          const mime = /^(image\/(png|jpeg|gif|webp|bmp)|application\/(pdf|zip|msword|vnd\.openxmlformats-officedocument\.[a-z.]+|vnd\.ms-[a-z]+|octet-stream)|text\/(plain|csv|markdown)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/.test(rawMime)
            ? rawMime : 'application/octet-stream';
          const f = { file_id: 'F' + Date.now().toString(36).toUpperCase() + (seq++), order_id: id,
            kind, name, mime, size,
            data_base64: b64, createdAt: now() };
          await saveFile(f);
          await withPayLock(async () => { await refreshOrder(o, id);
            event(o, 'file', kind + ' ' + name); await saveOrder(o); });
          return send(req, res, 201, { ok: true, file_id: f.file_id, name, kind, size });
        });
      }
      const mFile = path.match(/^\/api\/orders\/([^/]+)\/files\/([^/]+)$/);
      if (req.method === 'GET' && mFile) {
        const f = await getFile(decodeURIComponent(mFile[2]));
        if (!f || f.order_id !== id) return send(req, res, 404, { ok: false, detail: '文件不存在' });
        const admin = isAdmin(req);
        if (!admin && !await canAccess(req, o, (req.headers['x-baoku-contact'] || url.searchParams.get('contact'))))
          return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
        if (f.kind === 'delivery' && !admin && !isFreeOrder(o) && o.status !== 'unlocked' && o.status !== 'delivered')
          return send(req, res, 403, { ok: false, detail: '付清尾款并用密钥解锁后才能下载交付文件' });
        return send(req, res, 200, { ok: true, name: f.name, mime: f.mime, data_base64: f.data_base64 });
      }
      if (req.method === 'POST' && action === 'review') {
        return readBody(req, res, 65536, async input => {
          if (!await canAccess(req, o, input.contact))
            return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
          if (!['unlocked', 'delivered'].includes(o.status))
            return send(req, res, 422, { ok: false, detail: '交付解锁后才能评价' });
          const rating = Math.max(1, Math.min(5, Number(input.rating) || 0));
          const text = clean(input.text, 500);
          if (!rating || text.length < 4) return send(req, res, 422, { ok: false, detail: '评分和评价必填' });
          const rows = await listReviews(false);
          if (rows.some(r => !r.type && r.order_id === id)) return send(req, res, 409, { ok: false, detail: '这单评价过啦' }); // 对账/投诉等同表行不算评价
          const r = { review_id: 'R' + Date.now().toString(36).toUpperCase() + (seq++), order_id: id,
            rating, text, service_type: o.service_type, approved: false, createdAt: now() };
          await saveReview(r);
          return send(req, res, 201, { ok: true, detail: '评价已提交，审核后展示' });
        });
      }
    }
    return send(req, res, 404, { ok: false, detail: 'not found' });
  } catch (e) {
    console.error('api error', e.message, 'status=' + (e.status != null ? e.status : '-'), 'table=' + (e.table || '-'));
    return send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' });
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 60000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.listen(port, '0.0.0.0', () =>
  console.log('order-api listening on ' + port + ' db=' + (USE_SB ? 'supabase' : 'memory')));
