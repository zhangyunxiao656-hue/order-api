'use strict';
const { spawn } = require('child_process');
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function run(port,ipinfo,fn){
 const srv=spawn('node',['server.js'],{cwd:__dirname,env:Object.assign({},process.env,{PORT:String(port),SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',ADMIN_TOKEN:'t',FORUM_TEST_CODE:'123456',FORUM_TEST_IPINFO:JSON.stringify(ipinfo)})});
 const base='http://127.0.0.1:'+port;
 const call=async(m,p,b)=>{const r=await fetch(base+p,{method:m,headers:{'Content-Type':'application/json','X-Forwarded-For':'203.0.113.9'},body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}};
 try{for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok)break}catch(e){}await new Promise(r=>setTimeout(r,100))}await fn(call)}
 finally{srv.kill()}
}
const proofImg=n=>'data:image/png;base64,'+Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(200,n)]).toString('base64');
(async()=>{
 await run(3241,{org:'China Telecom',asn:'AS4134',city:'Xian',ptr:''},async call=>{
  let r=await call('GET','/health');
  ok('health forum-verify-v3',(r.d.features||[]).includes('forum-verify-v3'));
  r=await call('GET','/api/forum/verify/schools?q='+encodeURIComponent('清华'));
  ok('autocomplete alias qinghua',r.status===200&&r.d.schools.includes('清华大学'));
  r=await call('GET','/api/forum/verify/schools?q='+encodeURIComponent('西安电子'));
  ok('autocomplete expanded domain school',r.d.schools.includes('西安电子科技大学'));
  r=await call('POST','/api/forum/verify/start',{nickname:'阿西',school:'西电',edu_email:'ax@xidian.edu.cn'});
  ok('expanded edu domain send code',r.status===200);
  r=await call('POST','/api/forum/verify/confirm',{nickname:'阿西',school:'西电',edu_email:'ax@xidian.edu.cn',code:'123456'});
  ok('alias canonical to full school',r.status===201&&r.d.school==='西安电子科技大学');
  r=await call('POST','/api/forum/verify/apply',{nickname:'小卡',school:'北大',card_no:'20240001',note:'录取通知书',proof_type:'学生证',proof_image:proofImg(37)});
  ok('card alias canonical pending',r.status===201&&r.d.school==='北京大学'&&r.d.status==='pending');
  r=await call('POST','/api/forum/verify/start',{nickname:'假的',school:'清华',edu_email:'fake@qq.com'});
  ok('non-edu email still rejected',r.status===422);
 });
 await run(3242,{org:'CERNET2',asn:'AS23910',city:'Beijing',ptr:''},async call=>{
  const r=await call('GET','/api/forum/verify/probe');
  ok('CERNET2 ASN generic edu',r.d.edu_network===true&&r.d.generic_edu===true);
 });
 console.log(pass+'/'+(pass+fail)); process.exit(fail?1:0);
})();
