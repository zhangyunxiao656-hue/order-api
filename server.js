const http = require('http');
const port = process.env.PORT || 3000;
let orders = [];
let nextId = 1;
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    return send(res, 200, { ok: true, status: 'ok', service: 'order-api', time: new Date().toISOString() });
  }
  if (req.method === 'GET' && url.pathname === '/api/orders') {
    return send(res, 200, { ok: true, orders });
  }
  if (req.method === 'POST' && url.pathname === '/api/orders') {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      let input = {};
      try { input = data ? JSON.parse(data) : {}; } catch (e) { return send(res, 400, { ok: false, error: 'invalid json' }); }
      const order = { id: nextId++, items: input.items || [], total: input.total || 0, status: 'created', createdAt: new Date().toISOString() };
      orders.push(order);
      return send(res, 201, { ok: true, order });
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/') {
    return send(res, 200, { ok: true, service: 'order-api', endpoints: ['/health', '/api/health', '/api/orders'] });
  }
  return send(res, 404, { ok: false, error: 'not found' });
});
server.listen(port, '0.0.0.0', () => console.log('order-api listening on ' + port));
