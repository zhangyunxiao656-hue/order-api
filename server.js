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
const port = process.env.PORT || 3000;
const ALLOWED = (process.env.ALLOWED_ORIGIN ||
  'https://zhangyunxiao656-hue.github.io,https://baoku.cc.cd,https://strong-halva-4a24c3.netlify.app,http://localhost:8000,http://127.0.0.1:8000')
  .split(',').map(s => s.trim()).filter(Boolean);
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const USE_SB = Boolean(SB_URL && SB_KEY);
const ADMIN = process.env.ADMIN_TOKEN || '';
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
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || '宝库接单';
const REQUIRE_EMAIL_CODE = process.env.REQUIRE_EMAIL_CODE === '1';
const MAX_FILE = 3 * 1024 * 1024;

const mem = { users: new Map(), sessions: new Map(), orders: new Map(), files: new Map(), reviews: [] };
const payEvents = []; // recent alipay-notify attempts, newest first, cap 100, no secrets
function recordPayEvent(e){ payEvents.unshift(Object.assign({at:new Date().toISOString()},e)); if(payEvents.length>100)payEvents.length=100; }
let seq = 1;
const hits = new Map();
const loginFails = new Map(); // email -> [timestamps], 10 fails/10min locks
const LABELS = { pending_clarify: '待问清要求', quoted: '待付款', deposit_paid: '已付定金', in_progress: '制作中',
  preview: '待验收', revising: '修改中', accepted: '已验收', balance_paid: '已付尾款', unlocked: '已解锁交付',
  delivered: '已交付', cancelled: '已取消', refunded: '已退款' };

function cors(req, res) {
  const o = req.headers.origin || '';
  if (ALLOWED.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Token,Authorization,X-Notify-Secret');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}
function send(req, res, status, body) {
  cors(req, res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  res.end(JSON.stringify(body));
}
function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
function now() { return new Date().toISOString(); }
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function rateLimited(req, limit, bucket) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(x=>x.trim()).filter(Boolean);
  const ip = (bucket || 'general') + '|' + (xff.length ? xff[xff.length-1] : (req.socket.remoteAddress || ''));
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter(x => t - x < 60000);
  arr.push(t); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > (limit || 60);
}
function readBody(req, res, limit, cb) {
  let d = '', over = false;
  req.setEncoding('utf8');
  const run = v => { try { const r = cb(v);
    if (r && r.catch) r.catch(e => { console.error('api error', e && e.message);
      if (res && !res.headersSent) send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' }); });
  } catch (e) { console.error('api error', e && e.message);
    if (res && !res.headersSent) send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' }); } };
  req.on('data', c => { d += c; if (d.length > limit && !over) { over = true; run('__too_large__'); req.destroy(); } });
  req.on('error', () => { if (!over) { over = true; run(null); } });
  req.on('end', () => { if (over) return; try { run(d ? JSON.parse(d) : {}); } catch (e) { run(null); } });
}
/* Serialize money-path mutations (order dedup/quote/paid/notify/redeem) so two
   concurrent callbacks cannot both match/issue on the same quoted order. */
async function refreshOrder(o, id) { const cur = await getOrder(id);
  if (cur && cur !== o) { for (const k of Object.keys(o)) delete o[k]; Object.assign(o, cur); } return o; }
let payChain = Promise.resolve();
function withPayLock(fn) { const run = () => fn(); const p = payChain.then(run, run);
  payChain = p.then(() => {}, () => {}); return p; }
function notify(event, order) {
  if (!WEBHOOK) return;
  fetch(WEBHOOK, { method: 'POST', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, order_id: order.order_id, status: order.status,
      subject: order.subject, amount: order.pay_amount || null, at: now() }) }).catch(() => {});
}

/* ---- Supabase REST ---- */
async function sb(path, opts) {
  const r = await fetch(SB_URL + '/rest/v1/' + path, Object.assign({ signal: AbortSignal.timeout(10000) }, opts, {
    headers: Object.assign({ apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY,
      'Content-Type': 'application/json' }, (opts && opts.headers) || {}) }));
  const text = await r.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch (e) {}
  return { status: r.status, body };
}
async function sbUpsert(table, row, conflict) {
  const r = await sb(table + '?on_conflict=' + conflict, { method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
  if (r.status >= 300) throw new Error(table + ' upsert ' + r.status);
}
async function sbSelect(table, query) {
  const r = await sb(table + '?' + query);
  if (r.status !== 200) throw new Error(table + ' select ' + r.status);
  return Array.isArray(r.body) ? r.body : [];
}

/* ---- users / sessions ---- */
function hashPass(p, salt) { return crypto.scryptSync(p, salt, 64).toString('hex'); }
async function getUser(email) {
  if (!USE_SB) return mem.users.get(email) || null;
  const rows = await sbSelect('shop_users', 'email=eq.' + encodeURIComponent(email) + '&select=email,salt,password_hash,phone');
  const r = rows[0];
  return r ? { email: r.email, salt: r.salt, hash: r.password_hash, phone: r.phone || '' } : null;
}
async function createUser(email, salt, hash, phone) {
  if (!USE_SB) { if (mem.users.has(email)) return false; mem.users.set(email, { email, salt, hash, phone }); return true; }
  const r = await sb('shop_users', { method: 'POST', headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ email, salt, password_hash: hash, phone: phone || null }) });
  if (r.status === 409) return false;
  if (r.status !== 201) throw new Error('create user ' + r.status);
  return true;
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
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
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
function isAdmin(req) { return Boolean(ADMIN) && safeEq(req.headers['x-admin-token'] || '', ADMIN); }
async function dropAllSessions(email) {
  if (!USE_SB) { for (const [k, v] of mem.sessions) if (v.email === email) mem.sessions.delete(k); return; }
  await sb('shop_sessions?email=eq.' + encodeURIComponent(email), { method: 'DELETE' }).catch(() => {});
}

/* ---- email verification codes (Mailjet; 审核通过+配 MAILJET_API_KEY/SECRET 后真发) ----
   限频：同邮箱同用途 60 秒冷却、每天最多 5 封；码 6 位、5 分钟过期、错 5 次作废、只存哈希。
   码存内存：单实例够用，重启后未用码失效需重发（不存明文、不进日志）。 */
const mailCodes = new Map(); // email|purpose -> {hash,salt,exp,attempts,lastSent,day,count}
function mailProvider() {
  if (MAIL_PROVIDER) return MAIL_PROVIDER;
  if (APPWRITE_ENDPOINT && APPWRITE_PROJECT) return 'appwrite';
  if (AHA_KEY && AHA_ACCT) return 'ahasend';
  if (MAILEROO_KEY) return 'maileroo';
  if (BREVO_KEY) return 'brevo';
  if (MAILTRAP_KEY) return 'mailtrap';
  if (SENDPULSE_KEY || (SENDPULSE_ID && SENDPULSE_SECRET)) return 'sendpulse';
  if (SENDGRID_KEY) return 'sendgrid';
  if (ZEPTO_KEY) return 'zeptomail';
  if (MAILERSEND_KEY) return 'mailersend';
  if (RESEND_KEY) return 'resend';
  if (EMAILJS_SERVICE && EMAILJS_TEMPLATE && EMAILJS_PUBLIC) return 'emailjs';
  if (SMTP_HOST && SMTP_USER && SMTP_PASS) return 'smtp';
  if (ELASTIC_KEY) return 'elasticemail';
  if (SMTP2GO_KEY) return 'smtp2go';
  if (MJ_KEY && MJ_SECRET) return 'mailjet';
  return '';
}
function mailConfigured() { return Boolean(mailProvider()); }
async function mailPost(url, headers, payload, name) {
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify(payload) });
  const body = await r.text();
  let j = null; try { j = JSON.parse(body); } catch (e) {}
  const failed = j && (j.failed > 0 || (j.failures && j.failures.length) || j.success === false || j.result === false || j.error || (j.errors && j.errors.length));
  if (!r.ok || failed) throw new Error(name + ' ' + r.status + ' ' + body.slice(0, 200));
  return true;
}
async function sendMail(to, subject, text) {
  const from = MAIL_FROM, name = MAIL_FROM_NAME, prov = mailProvider();
  if (prov === 'ahasend') return mailPost(
    'https://api.ahasend.com/v2/accounts/' + AHA_ACCT + '/messages',
    { Authorization: 'Bearer ' + AHA_KEY },
    { from: { email: from, name }, recipients: [{ email: to }], subject, text_content: text }, prov);
  if (prov === 'maileroo') return mailPost('https://smtp.maileroo.com/api/v2/emails',
    { 'X-Api-Key': MAILEROO_KEY },
    { from: { address: from, display_name: name }, to: [{ address: to }], subject, plain: text }, prov);
  if (prov === 'brevo') return mailPost('https://api.brevo.com/v3/smtp/email',
    { 'api-key': BREVO_KEY },
    { sender: { email: from, name }, to: [{ email: to }], subject, textContent: text }, prov);
  if (prov === 'elasticemail') return mailPost('https://api.elasticemail.com/v4/emails/transactional',
    { 'X-ElasticEmail-ApiKey': ELASTIC_KEY },
    { Recipients: { To: [to] }, Content: { From: name + ' <' + from + '>', Subject: subject,
      Body: [{ ContentType: 'PlainText', Content: text }] } }, prov);
  if (prov === 'smtp2go') return mailPost('https://api.smtp2go.com/v3/email/send',
    { 'X-Smtp2go-Api-Key': SMTP2GO_KEY },
    { sender: name + ' <' + from + '>', to: [to], subject, text_body: text }, prov);
  if (prov === 'mailjet') return mailPost('https://api.mailjet.com/v3.1/send',
    { Authorization: 'Basic ' + Buffer.from(MJ_KEY + ':' + MJ_SECRET).toString('base64') },
    { Messages: [{ From: { Email: from, Name: name }, To: [{ Email: to }], Subject: subject, TextPart: text }] }, prov);
  if (prov === 'mailtrap') return mailPost('https://send.api.mailtrap.io/api/send',
    { Authorization: 'Bearer ' + MAILTRAP_KEY },
    { from: { email: from, name }, to: [{ email: to }], subject, text }, prov);
  if (prov === 'sendpulse') {
    let token = SENDPULSE_KEY;
    if (!token) {
      const r = await fetch('https://api.sendpulse.com/oauth/access_token', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials', client_id: SENDPULSE_ID, client_secret: SENDPULSE_SECRET }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.access_token) throw new Error('sendpulse oauth ' + r.status);
      token = j.access_token;
    }
    return mailPost('https://api.sendpulse.com/smtp/emails', { Authorization: 'Bearer ' + token },
      { email: { subject, text, html: Buffer.from('<p>' + text + '</p>').toString('base64'),
        from: { name, email: from }, to: [{ email: to }] } }, prov);
  }
  if (prov === 'sendgrid') return mailPost('https://api.sendgrid.com/v3/mail/send',
    { Authorization: 'Bearer ' + SENDGRID_KEY },
    { personalizations: [{ to: [{ email: to }] }], from: { email: from, name }, subject,
      content: [{ type: 'text/plain', value: text }] }, prov);
  if (prov === 'zeptomail') return mailPost(ZEPTO_HOST.replace(/\/+$/, '') + '/v1.1/email',
    { Authorization: 'Zoho-enczapikey ' + ZEPTO_KEY },
    { from: { address: from, name }, to: [{ email_address: { address: to } }], subject, textbody: text }, prov);
  if (prov === 'mailersend') return mailPost('https://api.mailersend.com/v1/email',
    { Authorization: 'Bearer ' + MAILERSEND_KEY },
    { from: { email: from, name }, to: [{ email: to }], subject, text }, prov);
  if (prov === 'resend') return mailPost('https://api.resend.com/emails',
    { Authorization: 'Bearer ' + RESEND_KEY },
    { from: name + ' <' + from + '>', to: [to], subject, text }, prov);
  if (prov === 'emailjs') return mailPost('https://api.emailjs.com/api/v1.0/email/send', {},
    Object.assign({ service_id: EMAILJS_SERVICE, template_id: EMAILJS_TEMPLATE, user_id: EMAILJS_PUBLIC,
      template_params: { to_email: to, email: to, subject, message: text, from_name: name } },
      EMAILJS_PRIVATE ? { accessToken: EMAILJS_PRIVATE } : {}), prov);
  if (prov === 'smtp') return smtpSend(to, subject, text);
  throw new Error('no mail provider configured');
}
/* Generic SMTP (465 implicit TLS / 587 STARTTLS / plain for local test SMTP_SECURE=0).
   Unlocks Gmail app-password, Zoho, SendPulse/ZeptoMail/Mailtrap SMTP credentials. */
function smtpSend(to, subject, text) {
  return new Promise((resolve, reject) => {
    const secure = SMTP_SECURE != null ? SMTP_SECURE === '1' : SMTP_PORT === 465;
    let sock = secure ? tls.connect(SMTP_PORT, SMTP_HOST, { servername: SMTP_HOST })
                      : net.connect(SMTP_PORT, SMTP_HOST);
    let buf = '', step = 0, upgraded = secure;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('smtp timeout')); }, 20000);
    const done = err => { clearTimeout(timer); try { sock.end(); } catch (e) {} err ? reject(err) : resolve(true); };
    const cmd = c => sock.write(c + '\r\n');
    const b64 = v => Buffer.from(String(v)).toString('base64');
    const mime = 'From: =?UTF-8?B?' + b64(MAIL_FROM_NAME) + '?= <' + MAIL_FROM + '>\r\nTo: <' + to +
      '>\r\nSubject: =?UTF-8?B?' + b64(subject) + '?=\r\nMIME-Version: 1.0\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
      b64(text).replace(/(.{76})/g, '$1\r\n') + '\r\n.\r\n';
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
  const r = await fetch(APPWRITE_ENDPOINT + '/account/tokens/email', { method: 'POST', signal: AbortSignal.timeout(15000),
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
  if (!rec || rec.exp < Date.now()) return false;
  if (rec.attempts >= 5) { mailCodes.delete(codeKey(email, purpose)); return false; }
  rec.attempts++;
  const ok = rec.appwriteToken ? await appwriteVerify(rec.appwriteToken, code)
    : safeEq(sha(rec.salt + ':' + String(code || '').trim()), rec.hash);
  if (ok) mailCodes.delete(codeKey(email, purpose));
  return ok;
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
  if (!USE_SB) { const i=mem.reviews.findIndex(x=>x.review_id===r.review_id); if(i>=0)mem.reviews[i]=r; else mem.reviews.push(r); return; }
  await sbUpsert('shop_reviews', { review_id: r.review_id, order_id: r.order_id, approved: r.approved, data: r }, 'review_id');
}
async function listReviews(approvedOnly) {
  if (!USE_SB) return mem.reviews.filter(r => !approvedOnly || r.approved);
  const rows = await sbSelect('shop_reviews', 'select=data' + (approvedOnly ? '&approved=eq.true' : '') + '&limit=200');
  return rows.map(r => r.data);
}
function publicOrder(o, full) {
  const out = { order_id: o.order_id, status: o.status, status_label: LABELS[o.status] || o.status,
    subject: o.subject, service_type: o.service_type, tier: o.tier, delivery_format: o.delivery_format,
    deadline: o.deadline, createdAt: o.createdAt, updatedAt: o.updatedAt,
    quote_amount: o.quote_amount || null, pay_amount: o.pay_amount || null, tail: o.tail || null,
    pay_stage: o.pay_stage || null, pay_expires_at: o.pay_expires_at || null, pay_sig: o.pay_sig || null,
    events: o.events || [] };
  if (full) { out.requirements = o.requirements; out.contact = o.contact; out.user_email = o.user_email;
    out.notes = o.notes; out.school = o.school; out.paid_channel = o.paid_channel || null; }
  return out;
}
function event(o, type, note) { (o.events = o.events || []).push({ type, note: clean(note, 300), at: now() }); }
function paySig(o) {
  if (!SIGN_SECRET) return null;
  return crypto.createHmac('sha256', SIGN_SECRET)
    .update([o.order_id, o.pay_amount, o.tail, o.pay_expires_at].join('|')).digest('hex').slice(0, 32);
}
function keyCipherKey(){return crypto.createHash('sha256').update(SIGN_SECRET||ADMIN||NOTIFY_SECRET||'baoku-local').digest();}
function encryptKey(key){const iv=crypto.randomBytes(12);const c=crypto.createCipheriv('aes-256-gcm',keyCipherKey(),iv);
  const enc=Buffer.concat([c.update(key,'utf8'),c.final()]);return [iv.toString('base64'),c.getAuthTag().toString('base64'),enc.toString('base64')].join('.');}
function decryptKey(v){try{const a=String(v||'').split('.');if(a.length!==3)return null;
  const d=crypto.createDecipheriv('aes-256-gcm',keyCipherKey(),Buffer.from(a[0],'base64'));
  d.setAuthTag(Buffer.from(a[1],'base64'));return Buffer.concat([d.update(Buffer.from(a[2],'base64')),d.final()]).toString('utf8');}catch(e){return null;}}
async function issueKey(o,amount,channel,notifyId){
  const raw=crypto.randomBytes(8).toString('hex').toUpperCase();
  const key='KEY-'+raw.slice(0,4)+'-'+raw.slice(4,8)+'-'+raw.slice(8,12)+'-'+raw.slice(12,16);
  o.key_hash=sha(key);o.key_enc=encryptKey(key);o.key_used=false;
  o.paid_channel=channel;o.paid_amount=amount;o.paid_at=now();
  if(notifyId)o.notify_id=notifyId;
  o.status=o.pay_stage==='balance'?'balance_paid':'deposit_paid';
  event(o,'paid',channel+' 到账 '+amount);await saveOrder(o);notify('order_paid',o);return key;}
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  try {
    if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && (path === '/health' || path === '/api/health')) {
      return send(req, res, 200, { ok: true, status: 'ok', service: 'order-api',
        db: USE_SB ? 'supabase' : 'memory', admin: Boolean(ADMIN), sign: Boolean(SIGN_SECRET),
        mail: mailConfigured(), mail_provider: mailProvider() || null, pay_notify: Boolean(NOTIFY_SECRET),
        pay_events: payEvents.length, last_pay_event_at: payEvents[0] ? payEvents[0].at : null,
        features: ['auth', 'email-code', 'orders', 'quote', 'pay-key', 'files', 'reviews', 'admin', 'alipay-notify', 'complaints'], time: now() });
    }
    if (req.method === 'GET' && path === '/') {
      return send(req, res, 200, { ok: true, service: 'order-api', health: '/health' });
    }
    if (req.method === 'GET' && path === '/api/reviews') {
      let rows=[]; try{ rows = await listReviews(true); }catch(e){ rows=[]; }
      return send(req, res, 200, { ok: true, reviews: rows.map(r => ({ rating: r.rating, text: r.text,
        service_type: r.service_type, at: r.createdAt })) });
    }
    if (req.method === 'GET' && (path === '/api/admin/pay-events' || path === '/api/pay/events')) {
      const okAuth = isAdmin(req) || (NOTIFY_SECRET && safeEq(req.headers['x-notify-secret'] || '', NOTIFY_SECRET));
      if (!okAuth) return send(req, res, 403, { ok: false, detail: 'forbidden' });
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
        if (channel === 'alipay' && pkg && pkg !== 'com.eg.android.AlipayGphone') {
          recordPayEvent(Object.assign({}, baseEv, {result:'package_mismatch',status:422,matched:false,amount:parseAmount(input)}));
          return send(req, res, 422, { ok: false, matched: false, detail: 'package mismatch' }); }
        const amount = parseAmount(input);
        if (!(amount > 0)) { recordPayEvent(Object.assign({}, baseEv, {result:'amount_not_found',status:422,matched:false,amount:null})); return send(req, res, 422, { ok: false, matched: false, detail: 'amount not found' }); }
        const notifyId = clean(input.notification_id || input.dedupe_key, 200) ||
          sha(channel + '|' + amount + '|' + clean(input.title,200) + '|' + clean(input.text,500) + '|' + clean(input.posted_at,50));
        const all = await listOrders();
        const dup = all.find(o => o.notify_id === notifyId && o.key_hash);
        if (dup) { recordPayEvent(Object.assign({}, baseEv, {result:'dedup',status:200,matched:true,amount,order_id:dup.order_id}));
          return send(req, res, 200, { ok: true, matched: true, dedup: true,
          order_id: dup.order_id, status: dup.status, key_issued: true }); }
        const t = Date.now();
        const cands = all.filter(o => o.status === 'quoted' && o.pay_amount &&
          Math.abs(o.pay_amount - amount) < 0.001 &&
          (!o.pay_expires_at || new Date(o.pay_expires_at).getTime() > t));
        if (!cands.length) { recordPayEvent(Object.assign({}, baseEv, {result:'unmatched',status:202,matched:false,amount}));
          return send(req, res, 202, { ok: true, matched: false, amount,
          detail: 'no quoted order with exact amount' }); }
        if (cands.length > 1) { recordPayEvent(Object.assign({}, baseEv, {result:'ambiguous',status:409,matched:false,amount,candidates:cands.map(o=>o.order_id)}));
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
        const sigOk = !SIGN_SECRET || safeEq(clean(input.sig, 64), o.pay_sig || '');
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
        if (prev && t - prev.lastSent < 60000)
          return send(req, res, 429, { ok: false, detail: '验证码刚发过，请60秒后再试' });
        const count = prev && prev.day === day ? prev.count : 0;
        if (count >= 5)
          return send(req, res, 429, { ok: false, detail: '今天发送次数已达上限，明天再试' });
        try {
          // 防枚举：reset 只给已注册邮箱真发，register 只给未注册真发，对外口径一致
          const exists = Boolean(await getUser(email));
          const shouldSend = purpose === 'reset' ? exists : !exists;
          if (shouldSend && mailProvider() === 'appwrite') {
            const tokenId = await appwriteSendCode(email);
            mailCodes.set(key, { appwriteToken: tokenId, exp: t + 900000,
              attempts: 0, lastSent: t, day, count: count + 1 });
          } else if (shouldSend) {
            const code = String(crypto.randomInt(100000, 1000000));
            const salt = crypto.randomBytes(8).toString('hex');
            await sendMail(email, '宝库接单验证码：' + code,
              '你的验证码是 ' + code + '，5分钟内有效。不是你本人操作请忽略，不要把验证码告诉任何人。');
            mailCodes.set(key, { hash: sha(salt + ':' + code), salt, exp: t + 300000,
              attempts: 0, lastSent: t, day, count: count + 1 });
          } else {
            mailCodes.set(key, { hash: '', salt: '', exp: 0, attempts: 99, lastSent: t, day, count: count + 1 });
          }
          return send(req, res, 200, { ok: true, mail_configured: true,
            detail: '如邮箱可用，验证码已发送，' + (mailProvider() === 'appwrite' ? '15' : '5') + '分钟内有效' });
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
        if (np.length < 8) return send(req, res, 422, { ok: false, detail: '新密码至少8位' });
        if (!await verifyCode(email, 'reset', input.code))
          return send(req, res, 401, { ok: false, detail: '验证码不对或已过期，请重新发送' });
        try {
          const u = await getUser(email);
          if (!u) return send(req, res, 401, { ok: false, detail: '验证码不对或已过期，请重新发送' });
          const salt = crypto.randomBytes(16).toString('hex');
          await updateUser(email, { salt, hash: hashPass(np, salt) });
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
        const phone = clean(input.phone, 30);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || pass.length < 8)
          return send(req, res, 422, { ok: false, detail: '邮箱格式不对，或密码少于8位' });
        if (phone && !/^[+0-9][0-9 -]{5,20}$/.test(phone))
          return send(req, res, 422, { ok: false, detail: '手机号格式不对' });
        try {
          if (path.endsWith('register')) {
            if ((REQUIRE_EMAIL_CODE || input.code) && !await verifyCode(email, 'register', input.code))
              return send(req, res, 401, { ok: false, detail: '邮箱验证码不对或已过期，请重新发送' });
            const salt = crypto.randomBytes(16).toString('hex');
            if (!await createUser(email, salt, hashPass(pass, salt), phone))
              return send(req, res, 409, { ok: false, detail: '这个邮箱注册过啦，直接登录吧' });
          } else {
            const lf = (loginFails.get(email) || []).filter(x => Date.now() - x < 600000);
            if (lf.length >= 10) return send(req, res, 429, { ok: false, detail: '尝试太频繁，请10分钟后再试' });
            const u = await getUser(email);
            if (!u || !safeEq(hashPass(pass, u.salt), u.hash)) {
              lf.push(Date.now()); loginFails.set(email, lf);
              return send(req, res, 401, { ok: false, detail: '邮箱或密码不对哦' }); }
            loginFails.delete(email);
          }
          const token = crypto.randomBytes(32).toString('hex');
          await createSession(token, email);
          const u = await getUser(email);
          return send(req, res, 200, { ok: true, token, user: { email, phone: (u && u.phone) || phone } });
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
      return send(req, res, 200, { ok: true, user: { email, phone: (u && u.phone) || '' },
        orders: orders.map(o => publicOrder(o, false)) });
    }
    if (req.method === 'POST' && path === '/api/auth/change-password') {
      const email = await authUser(req);
      if (!email) return send(req, res, 401, { ok: false, detail: '未登录' });
      return readBody(req, res, 65536, async input => {
        const u = await getUser(email);
        if (!u || !safeEq(hashPass(String(input.old_password || ''), u.salt), u.hash))
          return send(req, res, 401, { ok: false, detail: '原密码不对' });
        const np = String(input.new_password || '');
        if (np.length < 8) return send(req, res, 422, { ok: false, detail: '新密码至少8位' });
        const salt = crypto.randomBytes(16).toString('hex');
        await updateUser(email, { salt, hash: hashPass(np, salt) });
        return send(req, res, 200, { ok: true });
      });
    }
    if (req.method === 'POST' && path === '/api/auth/profile') {
      const email = await authUser(req);
      if (!email) return send(req, res, 401, { ok: false, detail: '未登录' });
      return readBody(req, res, 65536, async input => {
        const phone = clean(input.phone, 30);
        if (phone && !/^[+0-9][0-9 -]{5,20}$/.test(phone))
          return send(req, res, 422, { ok: false, detail: '手机号格式不对' });
        await updateUser(email, { phone });
        return send(req, res, 200, { ok: true, user: { email, phone } });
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
        const rawClientKey = clean(input.client_key, 5000);
        const clientKey = rawClientKey ? sha(rawClientKey) : '';
        if (clientKey) {
          const dup = (await listOrders(o => o.client_key === clientKey &&
            (o.contact === contact || (userEmail && o.user_email === userEmail))))[0];
          if (dup) return send(req, res, 200, { ok: true, dedup: true, order_id: dup.order_id,
            status: dup.status, status_label: LABELS[dup.status] });
        }
        const o = { order_id: 'BK' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase() + (seq++),
          subject, type: clean(input.type, 50), service_type: clean(input.service_type, 100),
          delivery_format: clean(input.delivery_format, 50), tier: clean(input.tier, 100),
          school: clean(input.school, 200), requirements, contact, user_email: userEmail,
          deadline: clean(input.deadline, 50) || null, notes: clean(input.notes, 2000),
          client_key: clientKey || null, status: 'pending_clarify', createdAt: now(), events: [] };
        event(o, 'created', '已提交，待问清要求');
        await saveOrder(o); notify('order_created', o);
        return send(req, res, 201, { ok: true, order_id: o.order_id, status: o.status,
          status_label: LABELS[o.status] });
      }));
    }
    if (req.method === 'GET' && path === '/api/orders') {
      if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
      const orders = await listOrders();
      return send(req, res, 200, { ok: true, orders: orders.map(o => publicOrder(o, true)) });
    }
    if (req.method === 'GET' && path === '/api/admin/export.csv') {
      if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
      const orders = await listOrders();
      const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const csv = 'order_id,status,subject,service_type,contact,user_email,quote_amount,pay_amount,createdAt\n' +
        orders.map(o => [o.order_id, o.status, o.subject, o.service_type, o.contact, o.user_email,
          o.quote_amount, o.pay_amount, o.createdAt].map(esc).join(',')).join('\n');
      cors(req, res);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(csv);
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
      if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
      const rows = await listReviews(false);
      return send(req, res, 200, { ok: true, complaints: rows.filter(r => r.type === 'complaint') });
    }
    if (req.method === 'GET' && path === '/api/admin/reviews') {
      if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
      return send(req, res, 200, { ok: true, reviews: await listReviews(false) });
    }
    const mReviewApprove = path.match(/^\/api\/admin\/reviews\/([^/]+)\/approve$/);
    if (req.method === 'POST' && mReviewApprove) {
      if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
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
      if (!admin && !await canAccess(req, o, url.searchParams.get('contact')))
        return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
      if (f.kind === 'delivery' && !admin && o.status !== 'unlocked' && o.status !== 'delivered')
        return send(req, res, 403, { ok: false, detail: '付清尾款并用密钥解锁后才能下载交付文件' });
      return send(req, res, 200, { ok: true, name: f.name, mime: f.mime, data_base64: f.data_base64 });
    }
    /* order detail + actions */
    const m = path.match(/^\/api\/orders\/([^/]+)(?:\/([a-z-]+))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]), action = m[2] || '';
      const o = await getOrder(id);
      if (!o) return send(req, res, 404, { ok: false, detail: '订单不存在' });
      if (req.method === 'GET' && !action) {
        if (!await canAccess(req, o, url.searchParams.get('contact')))
          return send(req, res, 200, { ok: true, order_id: o.order_id, status: o.status,
            status_label: LABELS[o.status] || o.status });
        const files = await listFiles(id);
        const ord = publicOrder(o, isAdmin(req));
        if (o.key_enc && !o.key_used) ord.delivery_key = decryptKey(o.key_enc);
        return send(req, res, 200, { ok: true, order: ord,
          files: files.map(f => ({ file_id: f.file_id, name: f.name, kind: f.kind, size: f.size, at: f.createdAt })) });
      }
      if (req.method === 'POST' && action === 'quote') {
        if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          const amount = Math.round(Number(input.amount) * 100) / 100;
          if (!(amount > 0 && amount <= 100000) ||
              Math.abs(Number(input.amount) * 100 - Math.round(Number(input.amount) * 100)) >= 0.001)
            return send(req, res, 422, { ok: false, detail: '金额不对' });
          const stage = clean(input.stage, 20) || 'deposit';
          if (!['deposit', 'balance'].includes(stage))
            return send(req, res, 422, { ok: false, detail: '报价阶段不对' });
          if (['cancelled', 'refunded', 'unlocked', 'delivered'].includes(o.status))
            return send(req, res, 409, { ok: false, detail: '这单状态不能再报价：' + o.status });
          const t = Date.now();
          const usedPay = new Set((await listOrders(x => x.status === 'quoted' && x.order_id !== id &&
            x.pay_amount && (!x.pay_expires_at || new Date(x.pay_expires_at).getTime() > t)))
            .map(x => Math.round(x.pay_amount * 100)));
          let tail = 1;
          while (tail <= 99 && usedPay.has(Math.round(amount * 100) + tail)) tail++;
          if (tail > 99) return send(req, res, 409, { ok: false, detail: '同金额待付单太多，稍后再报价' });
          o.quote_amount = amount; o.tail = tail;
          o.pay_amount = Math.round((amount + tail / 100) * 100) / 100;
          o.pay_stage = stage;
          o.pay_expires_at = new Date(Date.now() + 30 * 60000).toISOString();
          o.status = 'quoted'; o.pay_sig = paySig(o);
          /* New stage unpaid: previous stage key must not unlock or block re-issue. */
          delete o.key_hash; delete o.key_enc; o.key_used = false; delete o.notify_id;
          event(o, 'quoted', '报价 ' + amount + '，应付 ' + o.pay_amount);
          await saveOrder(o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false),
            pay_url_params: '?order=' + o.order_id + '&amount=' + o.pay_amount + '&tail=' + tail +
              (o.pay_sig ? '&sig=' + o.pay_sig : '') + '&exp=' + Date.parse(o.pay_expires_at) + '#paykey' });
        }));
      }
      if (req.method === 'POST' && action === 'paid') {
        if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
        return readBody(req, res, 65536, input => withPayLock(async () => {
          if (!input || typeof input !== 'object') return send(req, res, 400, { ok: false, detail: 'invalid json' });
          await refreshOrder(o, id);
          const amount = Number(input.amount);
          if (o.status !== 'quoted')
            return send(req, res, 409, { ok: false, detail: '这单不在待付款状态：' + o.status });
          if (!o.pay_amount || Math.abs(amount - o.pay_amount) >= 0.001)
            return send(req, res, 422, { ok: false, detail: '到账金额与应付分毫不差才发密钥，应付 ' + o.pay_amount });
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
        if (!isAdmin(req)) return send(req, res, 403, { ok: false, detail: 'forbidden' });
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
          o.status = action === 'accept' ? 'accepted' : 'revising';
          event(o, o.status, clean(input.note, 1000));
          await saveOrder(o); notify('order_' + o.status, o);
          return send(req, res, 200, { ok: true, order: publicOrder(o, false) });
        }));
      }
      if (req.method === 'POST' && action === 'files') {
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
          const b64 = String(input.data_base64 || '');
          const size = Math.floor(b64.length * 3 / 4);
          if (!b64 || size > MAX_FILE) return send(req, res, 422, { ok: false, detail: '文件为空或超过3MB' });
          const name = clean(input.name, 160).replace(/[\\/]/g, '_') || 'file';
          if (/\.(exe|bat|cmd|sh|js|html|htm|svg)$/i.test(name))
            return send(req, res, 422, { ok: false, detail: '这类文件不收，请压缩后传' });
          const f = { file_id: 'F' + Date.now().toString(36).toUpperCase() + (seq++), order_id: id,
            kind, name, mime: clean(input.mime, 80) || 'application/octet-stream', size,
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
        if (!admin && !await canAccess(req, o, url.searchParams.get('contact')))
          return send(req, res, 403, { ok: false, detail: '请登录下单账号，或填下单联系方式' });
        if (f.kind === 'delivery' && !admin && o.status !== 'unlocked' && o.status !== 'delivered')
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
          if (rows.some(r => r.order_id === id)) return send(req, res, 409, { ok: false, detail: '这单评价过啦' });
          const r = { review_id: 'R' + Date.now().toString(36).toUpperCase() + (seq++), order_id: id,
            rating, text, service_type: o.service_type, approved: false, createdAt: now() };
          await saveReview(r);
          return send(req, res, 201, { ok: true, detail: '评价已提交，审核后展示' });
        });
      }
    }
    return send(req, res, 404, { ok: false, detail: 'not found' });
  } catch (e) {
    console.error('api error', e.message);
    return send(req, res, 503, { ok: false, detail: '服务暂时不可用，请稍后再试' });
  }
});
server.listen(port, '0.0.0.0', () =>
  console.log('order-api listening on ' + port + ' db=' + (USE_SB ? 'supabase' : 'memory')));
