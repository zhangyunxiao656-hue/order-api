const http = require('http');
const port = process.env.PORT || 3000;
const ALLOWED = (process.env.ALLOWED_ORIGIN ||
  'https://zhangyunxiao656-hue.github.io,https://baoku.cc.cd,https://strong-halva-4a24c3.netlify.app')
  .split(',').map(s => s.trim()).filter(Boolean);
let orders = [];
let nextId = 1;
const hits = new Map();

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Admin-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}
function send(req, res, status, body) {
  cors(req, res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
function rateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 20;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    return send(req, res, 200, { ok: true, status: 'ok', service: 'order-api', time: new Date().toISOString() });
  }
  if (req.method === 'GET' && url.pathname === '/') {
    return send(req, res, 200, { ok: true, service: 'order-api', endpoints: ['/health', '/api/health', '/api/orders'] });
  }
  if (req.method === 'GET' && url.pathname === '/api/orders') {
    const token = process.env.ADMIN_TOKEN || '';
    if (!token || req.headers['x-admin-token'] !== token) {
      return send(req, res, 403, { ok: false, detail: 'forbidden' });
    }
    return send(req, res, 200, { ok: true, orders });
  }
  const mStatus = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (req.method === 'GET' && mStatus) {
    const o = orders.find(x => x.order_id === decodeURIComponent(mStatus[1]));
    if (!o) return send(req, res, 404, { ok: false, detail: '订单不存在' });
    return send(req, res, 200, { ok: true, order_id: o.order_id, status: o.status, status_label: o.status_label });
  }
  const mRedeem = url.pathname.match(/^\/api\/orders\/([^/]+)\/redeem$/);
  if (req.method === 'POST' && mRedeem) {
    // 密钥核验尚未接服务端密钥库：不假解锁，引导客服人工核对到账。
    return send(req, res, 422, { ok: false, detail: '密钥由客服核对到账后解锁，请把密钥和订单号发客服确认。' });
  }
  if (req.method === 'POST' && url.pathname === '/api/orders') {
    if (rateLimited(req)) return send(req, res, 429, { ok: false, detail: '提交太频繁，请稍后再试' });
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 65536) req.destroy();
    });
    req.on('end', () => {
      let input = {};
      try { input = data ? JSON.parse(data) : {}; } catch (e) { return send(req, res, 400, { ok: false, detail: 'invalid json' }); }
      const subject = clean(input.subject, 200);
      const contact = clean(input.contact, 200);
      const requirements = clean(input.requirements, 5000);
      if (!subject || contact.length < 5 || requirements.length < 20) {
        return send(req, res, 422, { ok: false, detail: '科目、联系方式（至少5位）、需求说明（至少20字）必填' });
      }
      const order = {
        order_id: 'BK' + Date.now().toString(36).toUpperCase() + (nextId++),
        subject,
        type: clean(input.type, 50),
        service_type: clean(input.service_type, 100),
        delivery_format: clean(input.delivery_format, 50),
        tier: clean(input.tier, 100),
        school: clean(input.school, 200),
        requirements,
        contact,
        deadline: clean(input.deadline, 50) || null,
        notes: clean(input.notes, 2000),
        status: 'pending_clarify',
        status_label: '待问清要求',
        createdAt: new Date().toISOString()
      };
      orders.push(order);
      return send(req, res, 201, { ok: true, order_id: order.order_id, status: order.status, status_label: order.status_label });
    });
    return;
  }
  return send(req, res, 404, { ok: false, detail: 'not found' });
});
server.listen(port, '0.0.0.0', () => console.log('order-api listening on ' + port));
