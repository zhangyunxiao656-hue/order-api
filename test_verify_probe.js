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
(async()=>{
 await run(3231,{org:'Datacamp Limited',asn:'AS60068',city:'Miami',ptr:'unn-1.datapacket.com'},async call=>{
  const r=await call('GET','/api/forum/verify/probe');
  ok('limited not MIT false positive',r.d.suggested_school===null&&r.d.edu_network===false);
  ok('detail self-fill not failure',r.d.detail.includes('自己填学校'));
 });
 await run(3232,{org:'China Education and Research Network',asn:'AS4538',city:'Beijing',ptr:''},async call=>{
  const r=await call('GET','/api/forum/verify/probe');
  ok('CERNET ASN generic edu',r.d.edu_network===true&&r.d.generic_edu===true&&r.d.next_step==='edu_email');
 });
 await run(3233,{org:'Tsinghua University',asn:'AS23910',city:'Beijing',ptr:'gw.tsinghua.edu.cn'},async call=>{
  let r=await call('GET','/api/forum/verify/probe');
  ok('specific school one_tap',r.d.next_step==='one_tap'&&r.d.suggested_school==='清华大学');
  r=await call('POST','/api/forum/verify/quick',{nickname:'小明'});
  ok('quick approved',r.status===201&&r.d.school==='清华大学');
 });
 await run(3234,{org:'China Telecom',asn:'AS4134',city:'Chengdu',ptr:''},async call=>{
  let r=await call('POST','/api/forum/verify/quick',{nickname:'路人'});
  ok('telecom exit quick rejected',r.status===403);
  r=await call('POST','/api/forum/verify/start',{nickname:'阿强',school:'四川大学',edu_email:'aq@scu.edu.cn'});
  ok('self-fill plus edu email works',r.status===200);
 });
 console.log(pass+'/'+(pass+fail)); process.exit(fail?1:0);
})();
