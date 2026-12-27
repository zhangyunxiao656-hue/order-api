'use strict';
const proofImg=n=>'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(200,n)]).toString('base64');

const { spawn } = require('child_process');
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function run(port,ipinfo,fn){
 const srv=spawn('node',['server.js'],{cwd:__dirname,env:Object.assign({},process.env,{PORT:String(port),SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',ADMIN_TOKEN:'t',FORUM_TEST_CODE:'123456',FORUM_TEST_IPINFO:JSON.stringify(ipinfo)})});
 const base='http://127.0.0.1:'+port;
 const call=async(m,p,b,h)=>{const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'203.0.113.9'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}};
 try{for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok)break}catch(e){}await new Promise(r=>setTimeout(r,100))}await fn(call)}
 finally{srv.kill()}
}
(async()=>{
 await run(3251,{org:'China Telecom',asn:'AS4134',city:'Xian',ptr:''},async call=>{
  let r=await call('GET','/health');
  ok('health forum-verify-cross',(r.d.features||[]).includes('forum-verify-cross'));
  r=await call('POST','/api/forum/verify/start',{nickname:'冒充',school:'清华大学',edu_email:'fake@xx.edu.cn'});
  ok('unknown domain impersonate known school rejected at start',r.status===422&&r.d.cross_conflict===true);
  r=await call('POST','/api/forum/verify/start',{nickname:'阿北',school:'清华大学',edu_email:'ab@pku.edu.cn'});
  ok('start warns forced correction to email school',r.status===200&&r.d.school==='北京大学'&&r.d.school_corrected===true);
  r=await call('POST','/api/forum/verify/confirm',{nickname:'阿北',school:'清华大学',edu_email:'ab@pku.edu.cn',code:'123456'});
  ok('confirm forced to email domain school',r.status===201&&r.d.school==='北京大学'&&r.d.school_corrected===true&&r.d.cross_confidence>=95);
  const tok=r.d.verify_token;
  r=await call('GET','/api/forum/verify/status',null,{'X-Forum-Token':tok});
  ok('status exposes cross signals',r.status===200&&r.d.cross_confidence>=95&&(r.d.cross_signals||[]).some(s=>s.k==='edu_email_domain'));
  r=await call('POST','/api/forum/verify/start',{nickname:'小明',school:'XX大学',edu_email:'xm@xx.edu.cn'});
  ok('unmapped school start ok',r.status===200);
  r=await call('POST','/api/forum/verify/confirm',{nickname:'小明',school:'XX大学',edu_email:'xm@xx.edu.cn',code:'123456'});
  ok('unmapped edu approve conf60',r.status===201&&r.d.school==='XX大学'&&r.d.cross_confidence===60);
  r=await call('POST','/api/forum/verify/start',{nickname:'同域假',school:'ZZ大学',edu_email:'b@xx.edu.cn'});
  ok('same domain different school rejected start',r.status===422&&r.d.cross_conflict===true);
  await call('POST','/api/forum/verify/start',{nickname:'同域假',school:'XX大学',edu_email:'b@xx.edu.cn'});
  r=await call('POST','/api/forum/verify/confirm',{nickname:'同域假',school:'ZZ大学',edu_email:'b@xx.edu.cn',code:'123456'});
  ok('same domain different school rejected confirm',r.status===422&&r.d.cross_conflict===true);
  r=await call('POST','/api/forum/verify/apply',{nickname:'卡一',school:'XX大学',card_no:'20240001',proof_type:'学生证',proof_image:proofImg(37)});
  ok('card apply pending',r.status===201&&r.d.status==='pending');
  r=await call('POST','/api/forum/verify/apply',{nickname:'卡二',school:'YY大学',card_no:'20240001',proof_type:'学生证',proof_image:proofImg(44)});
  ok('same card different school rejected',r.status===409&&r.d.cross_conflict===true);
 });
 await run(3252,{org:'Tsinghua University',asn:'AS23910',city:'Beijing',ptr:'gw.tsinghua.edu.cn'},async call=>{
  let r=await call('POST','/api/forum/verify/quick',{nickname:'访客',school:'北京大学'});
  ok('quick claimed vs network conflict rejected',r.status===422&&r.d.cross_conflict===true);
  r=await call('POST','/api/forum/verify/quick',{nickname:'清华生',school:'清华'});
  ok('quick claimed matches network approve',r.status===201&&r.d.school==='清华大学');
  await call('POST','/api/forum/verify/start',{nickname:'网校生',school:'清华大学',edu_email:'w@unknown.edu.cn'});
  r=await call('POST','/api/forum/verify/confirm',{nickname:'网校生',school:'清华大学',edu_email:'w@unknown.edu.cn',code:'123456'});
  ok('network+claimed agree overrides unknown domain',r.status===201&&r.d.school==='清华大学'&&r.d.cross_confidence===90);
  await call('POST','/api/forum/verify/start',{nickname:'串校',school:'XX大学',edu_email:'c@yy.edu.cn'});
  r=await call('POST','/api/forum/verify/confirm',{nickname:'串校',school:'XX大学',edu_email:'c@yy.edu.cn',code:'123456'});
  ok('claimed vs campus network rejected confirm',r.status===422&&r.d.cross_conflict===true);
  r=await call('POST','/api/forum/verify/apply',{nickname:'卡冲突',school:'XX大学',card_no:'20249999',proof_type:'学生证',proof_image:proofImg(51)});
  ok('card conflict flagged pending low conf',r.status===201&&r.d.status==='pending'&&r.d.cross_confidence===20);
  r=await call('GET','/api/admin/forum/verifications',null,{'X-Admin-Token':'t'});
  const v=(r.d.verifications||[]).find(x=>x.nickname==='卡冲突');
  ok('admin sees cross conflict',!!v&&(v.cross_conflicts||[]).includes('claimed_vs_campus_network'));
 });
 console.log(pass+'/'+(pass+fail)); process.exit(fail?1:0);
})();
