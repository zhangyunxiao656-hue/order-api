'use strict';
const { spawn } = require('child_process');
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function run(port,probe,fn){
 const srv=spawn('node',['server.js'],{cwd:__dirname,env:Object.assign({},process.env,{PORT:String(port),SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',ADMIN_TOKEN:'t',FORUM_TEST_CODE:'123456',FORUM_TEST_PROBE:JSON.stringify(probe)})});
 const base='http://127.0.0.1:'+port;
 const call=async(m,p,b)=>{const r=await fetch(base+p,{method:m,headers:{'Content-Type':'application/json','X-Forwarded-For':'203.0.113.9'},body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}};
 try{for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok)break}catch(e){}await new Promise(r=>setTimeout(r,100))}await fn(call,base)}
 finally{srv.kill()}
}
(async()=>{
 await run(3221,{org:'Tsinghua University',asn:'AS4538',city:'Beijing',edu_network:true,specific_edu:true,generic_edu:false,suggested_school:'清华大学',score:90,next_step:'one_tap',detail:'x'},async call=>{
  let r=await call('GET','/api/forum/verify/probe'); ok('probe one_tap no raw ip',r.d.next_step==='one_tap'&&!JSON.stringify(r.d).includes('203.0.113.9'));
  r=await call('POST','/api/forum/verify/quick',{nickname:'小明'}); ok('quick campus approved',r.status===201&&r.d.school==='清华大学'&&!!r.d.verify_token);
  r=await call('POST','/api/forum/verify/quick',{nickname:'小明'}); ok('quick duplicate rejected',r.status===409);
 });
 await run(3222,{org:'China Mobile',city:'Shanghai',edu_network:false,specific_edu:false,generic_edu:false,suggested_school:null,score:10,next_step:'edu_email_or_card',detail:'x'},async call=>{
  let r=await call('POST','/api/forum/verify/quick',{nickname:'路人'}); ok('non-campus quick rejected',r.status===403);
  r=await call('POST','/api/forum/verify/start',{nickname:'阿强',edu_email:'aq@pku.edu.cn'}); ok('edu start no school field',r.status===200);
  r=await call('POST','/api/forum/verify/confirm',{nickname:'阿强',school:'清华大学',edu_email:'aq@pku.edu.cn',code:'123456'});
  ok('email domain forces real school',r.status===201&&r.d.school==='北京大学');
 });
 console.log(pass+'/'+(pass+fail)); process.exit(fail?1:0);
})();
