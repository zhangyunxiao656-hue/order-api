'use strict';
const {spawn}=require('child_process');
const PORT=18791,BASE='http://127.0.0.1:'+PORT;
const env={...process.env,PORT:String(PORT), FREE_WEEK_END:'2020-01-01T00:00:00+08:00',ADMIN_TOKEN:'test-admin',PAY_SIGN_SECRET:'s',PAY_NOTIFY_SECRET:'n'};
delete env.SUPABASE_URL;delete env.SUPABASE_SERVICE_ROLE_KEY;
const srv=spawn('node',['server.js'],{cwd:__dirname,env,stdio:['ignore','pipe','pipe']});
let out='';srv.stdout.on('data',d=>out+=d);srv.stderr.on('data',d=>out+=d);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function req(m,p,b,h={}){const r=await fetch(BASE+p,{method:m,headers:{'Content-Type':'application/json',...h},body:b?JSON.stringify(b):undefined});let j=null;try{j=await r.json()}catch(e){}return{status:r.status,j};}
function assert(c,m){if(!c)throw new Error('FAIL '+m);console.log('PASS',m);}
const A={'X-Admin-Token':'test-admin'},N={'X-Notify-Secret':'n'};
const body={subject:'简历制作',contact:'a@example.com',requirements:'需要一份成品简历，目标岗位运营，交付Word和PDF。',service_type:'简历制作',idempotency_key:'idem-1'};
(async()=>{try{
 for(let i=0;i<50;i++){try{const h=await req('GET','/health');if(h.j&&h.j.ok)break;}catch(e){}await sleep(100);}
 const h=await req('GET','/health');assert(h.j.features.includes('perpay-hardening-v1')&&h.j.features.includes('pay-expire-10m'),'health feature pay-expire-10m');
 const o1=await req('POST','/api/orders',body);assert(o1.status===201,'create 201');
 const o2=await req('POST','/api/orders',body);assert(o2.status===200&&o2.j.dedup&&o2.j.order_id===o1.j.order_id,'idempotent dedup same order');
 const o3=await req('POST','/api/orders',{...body,subject:'翻译'});assert(o3.status===409,'same key diff payload 409');
 const id=o1.j.order_id;
 const q=await req('POST','/api/orders/'+id+'/quote',{amount:20,stage:'deposit'},A);
 const _expMs=Date.parse(q.j.order.pay_expires_at)-Date.now();assert(_expMs>590000&&_expMs<=600000,'pay expire 10m default got '+_expMs);
 assert(q.status===200&&q.j.order.pay_amount===20.01&&q.j.order.pay_status==='unpaid'&&q.j.order.original_amount===20,'quote slot+pay_status+original');
 const bad=await req('POST','/api/orders/'+id+'/paid',{amount:19.99},A);assert(bad.status===422,'amount mismatch 422');
 let recon=await req('GET','/api/admin/recon',null,A);assert(recon.j.kinds.amount_mismatch>=1,'recon amount_mismatch queued');
 const pay=await req('POST','/api/pay/alipay-notify',{package:'com.eg.android.AlipayGphone',amount:20.01,notification_id:'pp-1'},N);
 assert(pay.status===200&&pay.j.matched,'notify matched');
 const dup=await req('POST','/api/pay/alipay-notify',{package:'com.eg.android.AlipayGphone',amount:20.01,notification_id:'pp-1'},N);
 assert(dup.j.dedup===true,'notify dedup no reissue');
 const paid2=await req('POST','/api/orders/'+id+'/paid',{amount:20.01},A);assert(paid2.status===409,'manual paid after issue 409 unique key');
 // cooldown: new order same amount gets next tail not 20.01
 const b2=await req('POST','/api/orders',{...body,contact:'b@example.com',idempotency_key:'idem-2'});
 const q2=await req('POST','/api/orders/'+b2.j.order_id+'/quote',{amount:20,stage:'deposit'},A);
 assert(q2.j.order.pay_amount===20.02,'cooldown slot skipped 20.02 got '+q2.j.order.pay_amount);
 // unmatched recon
 const un=await req('POST','/api/pay/alipay-notify',{package:'com.eg.android.AlipayGphone',amount:77.77,notification_id:'pp-2'},N);
 assert(un.status===202&&un.j.recon==='paid_unmatched','unmatched recon queue');
 recon=await req('GET','/api/admin/recon',null,A);
 assert(recon.j.kinds.paid_unmatched>=1&&Array.isArray(recon.j.webhook_queue),'recon kinds+webhook queue');
 const retry=await req('POST','/api/admin/recon/retry',{},A);assert(retry.status===200,'recon retry endpoint');
 const noauth=await req('GET','/api/admin/recon');assert(noauth.status===401,'recon noauth 401');
 console.log('ALL PASS');
}catch(e){console.error(e.message);console.error(out);process.exitCode=1;}finally{srv.kill();}})();
