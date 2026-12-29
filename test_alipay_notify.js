'use strict';
const {spawn}=require('child_process');
const PORT=18787, BASE='http://127.0.0.1:'+PORT;
const env={...process.env,PORT:String(PORT), FREE_WEEK_END:'2020-01-01T00:00:00+08:00',ADMIN_TOKEN:'test-admin',PAY_SIGN_SECRET:'test-sign',PAY_NOTIFY_SECRET:'test-notify-secret'};
delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
const srv=spawn('node',['server.js'],{cwd:__dirname,env,stdio:['ignore','pipe','pipe']});
let out=''; srv.stdout.on('data',d=>out+=d); srv.stderr.on('data',d=>out+=d);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function req(method,path,body,headers={}){
  const r=await fetch(BASE+path,{method,headers:{'Content-Type':'application/json',...headers},body:body?JSON.stringify(body):undefined});
  let j=null; try{j=await r.json()}catch(e){}
  return {status:r.status,j};
}
function assert(c,m){ if(!c) throw new Error('FAIL '+m); console.log('PASS',m); }
(async()=>{
  try{
    for(let i=0;i<50;i++){ try{const h=await req('GET','/health'); if(h.j&&h.j.ok) break;}catch(e){} await sleep(100); }
    const h=await req('GET','/health'); assert(h.j.pay_notify===true,'health pay_notify=true');
    const o=await req('POST','/api/orders',{subject:'简历制作',contact:'test@example.com',requirements:'需要一份成品简历，目标岗位运营，交付Word和PDF文件。',service_type:'简历制作'});
    assert(o.status===201,'create order '+o.status);
    const id=o.j.order_id;
    const q=await req('POST','/api/orders/'+id+'/quote',{amount:25,stage:'deposit'},{'X-Admin-Token':'test-admin'});
    assert(q.status===200&&q.j.order.pay_amount===25.01,'quote pay_amount=25.01 got '+JSON.stringify(q.j));
    const bad=await req('POST','/api/pay/alipay-notify',{amount:25.01,package:'com.eg.android.AlipayGphone'},{'X-Notify-Secret':'wrong'});
    assert(bad.status===403,'wrong secret 403');
    const payload={package:'com.eg.android.AlipayGphone',title:'支付宝',text:'支付宝收款25.01元',posted_at:new Date().toISOString(),notification_id:'sim-001'};
    const n=await req('POST','/api/pay/alipay-notify',payload,{'X-Notify-Secret':'test-notify-secret'});
    assert(n.status===200&&n.j.matched&&n.j.order_id===id&&n.j.key_issued,'notify matched+key issued '+JSON.stringify(n.j));
    const dup=await req('POST','/api/pay/alipay-notify',payload,{'X-Notify-Secret':'test-notify-secret'});
    assert(dup.status===200&&dup.j.dedup===true,'duplicate dedup');
    const detail=await req('GET','/api/orders/'+id+'?contact='+encodeURIComponent('test@example.com'));
    assert(detail.j.order.status==='deposit_paid','status deposit_paid');
    assert(/^KEY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(detail.j.order.delivery_key||''),'owner sees delivery_key');
    const redeem=await req('POST','/api/orders/'+id+'/redeem',{key:detail.j.order.delivery_key});
    assert(redeem.status===200&&redeem.j.order.status==='unlocked','redeem unlocked');
    const un=await req('POST','/api/pay/alipay-notify',{package:'com.eg.android.AlipayGphone',title:'支付宝',text:'收款99.99元',notification_id:'sim-002'},{'X-Notify-Secret':'test-notify-secret'});
    assert(un.status===202&&un.j.matched===false,'unmatched 202');
    const pkg=await req('POST','/api/pay/alipay-notify',{package:'com.fake',amount:1,notification_id:'sim-003'},{'X-Notify-Secret':'test-notify-secret'});
    assert(pkg.status===422,'wrong package 422');
    const ev=await req('GET','/api/admin/pay-events?limit=20',null,{'X-Admin-Token':'test-admin'});
    assert(ev.status===200&&ev.j.count>=5,'pay-events count>=5 got '+JSON.stringify(ev.j).slice(0,300));
    assert(ev.j.events[0].result==='package_mismatch','newest event package_mismatch');
    assert(ev.j.events.some(e=>e.result==='matched'&&e.amount===25.01&&e.order_id===id),'matched event recorded');
    assert(ev.j.events.some(e=>e.result==='paid_unmatched'&&e.amount===99.99),'unmatched event recorded');
    assert(ev.j.events.some(e=>e.result==='bad_secret'),'bad_secret event recorded');
    const evNo=await req('GET','/api/admin/pay-events');
    assert(evNo.status===401,'pay-events no auth 401');
    const evNs=await req('GET','/api/pay/events?limit=5',null,{'X-Notify-Secret':'test-notify-secret'});
    assert(evNs.status===200&&evNs.j.events.length===5,'pay/events notify-secret auth');
    const h2=await req('GET','/health');
    assert(h2.j.pay_events>=5&&h2.j.last_pay_event_at,'health pay_events+last_at');
    console.log('ALL PASS');
  }catch(e){ console.error(e.message); console.error(out); process.exitCode=1; }
  finally{ srv.kill(); }
})();
