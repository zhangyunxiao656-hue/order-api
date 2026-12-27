'use strict';
/* 验证码邮件美化：SMTP 抓包验 multipart 纯文本+黑金 HTML、中文主题、发件人名 */
const { spawn } = require('child_process');
const net = require('net'); const fs = require('fs');
let captured = [];
const smtp = net.createServer(sock => {
  let dataMode = false, buf = '';
  sock.write('220 fake\r\n');
  sock.on('data', d => {
    const s = d.toString();
    if (dataMode) { buf += s; if (s.includes('\r\n.\r\n')) { dataMode = false; captured.push(buf); buf = ''; sock.write('250 queued\r\n'); } return; }
    for (const line of s.split('\r\n').filter(Boolean)) {
      if (/^(EHLO|HELO)/.test(line)) sock.write('250 fake\r\n');
      else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
      else if (/^(MAIL FROM|RCPT TO)/.test(line)) sock.write('250 ok\r\n');
      else if (line === 'DATA') { dataMode = true; sock.write('354 go\r\n'); }
      else if (line === 'QUIT') sock.write('221 bye\r\n');
      else sock.write('235 ok\r\n');
    }
  });
});
let fails = 0;
const ok = (n, c) => { console.log((c ? 'PASS' : 'FAIL') + ' ' + n); if (!c) fails++; };
const b64d = v => Buffer.from(v.replace(/\s/g, ''), 'base64').toString();
(async () => {
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  const env = Object.assign({}, process.env, { PORT: '3195', ADMIN_TOKEN: 't',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_SECURE: '0' });
  for (const k of Object.keys(env)) if (/SUPABASE|MAIL_PROVIDER|MAILJET|BREVO|AHASEND|MAILEROO|ELASTIC|SMTP2GO|MAILTRAP|SENDPULSE|SENDGRID|ZEPTO|MAILERSEND|RESEND|EMAILJS|APPWRITE/.test(k)) delete env[k];
  const srv = spawn('node', [__dirname + '/server.js'], { stdio: 'pipe', env });
  await new Promise(r => setTimeout(r, 700));
  try {
    const h = await (await fetch('http://127.0.0.1:3195/health')).json();
    ok('health mail-branded-html', h.features.includes('mail-branded-html'));
    const r = await fetch('http://127.0.0.1:3195/api/auth/send-code', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8000' },
      body: JSON.stringify({ email: 'a@test.com', purpose: 'register' }) });
    ok('send ok via smtp', r.status === 200 && captured.length === 1);
    const raw = captured[0];
    const subj = b64d((raw.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/) || [])[1] || '');
    const fromName = b64d((raw.match(/From: =\?UTF-8\?B\?([^?]+)\?=/) || [])[1] || '');
    ok('subject chinese branded with code', /^【宝库】验证码 \d{6}$/.test(subj));
    ok('sender name baoku', fromName === '宝库');
    ok('multipart alternative', raw.includes('multipart/alternative'));
    const parts = raw.split(/--baoku_[0-9a-f]+/).slice(1, 3).map(part => b64d(part.split('\r\n\r\n')[1] || ''));
    const code = (subj.match(/(\d{6})/) || [])[1];
    ok('text part chinese with code', parts[0].includes('验证码是 ' + code) && parts[0].includes('baoku.cc.cd'));
    const html = parts[1] || '';
    ok('html black-gold brand', html.includes('#141118') && html.includes('#e6c887') && html.includes('宝 库'));
    ok('html title and spaced code', html.includes('注册宝库账号') && html.includes(code.split('').join(' ')));
    ok('html expiry security footer', html.includes('10 分钟内有效') && html.includes('谨防冒充客服诈骗') && html.includes('https://baoku.cc.cd'));
    ok('no english otp copy', !/OTP|Enter the following|sign in to your/.test(html + subj));
    fs.writeFileSync(__dirname + '/../mail-beauty-preview.html', html.replace(code.split('').join(' '), '8 8 8 8 8 8'));
    const reg = await fetch('http://127.0.0.1:3195/api/auth/register', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8000' },
      body: JSON.stringify({ email: 'a@test.com', password: 'password1', code }) });
    ok('code from branded mail registers', reg.status === 200);
  } finally { srv.kill(); smtp.close(); }
  console.log(fails ? 'FAILURES ' + fails : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
