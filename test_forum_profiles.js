'use strict';
const { spawn } = require('child_process');
const port=3225, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features profiles',h.d.features.includes('forum-school-profiles')&&h.d.features.includes('forum-school-tips'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  let r=await call('GET','/api/forum/school-profiles');
  ok('12 seed schools',r.status===200&&r.d.total>=12);
  ok('profile sections',r.d.profiles.every(p=>p.school&&p.intro&&'study' in p&&'food' in p&&'play' in p));
  r=await call('GET','/api/forum/school-profiles?q='+encodeURIComponent('成都'));
  ok('search city',r.d.profiles.some(p=>p.school==='四川大学'));
  r=await call('POST','/api/forum/school-tips',{cat:'吃喝',text:'三食堂好吃'});
  ok('unverified blocked',r.status===401);
  await call('POST','/api/forum/verify/start',{nickname:'小明',school:'XX大学',edu_email:'xm@xx.edu.cn'});
  r=await call('POST','/api/forum/verify/confirm',{nickname:'小明',school:'XX大学',edu_email:'xm@xx.edu.cn',code:'123456'});
  const t=r.d.verify_token; ok('verified',!!t);
  r=await call('POST','/api/forum/school-tips',{cat:'吃喝',text:'三食堂二楼麻辣香锅便宜好吃'},tok(t));
  ok('tip posted to own school',r.status===200&&r.d.school==='XX大学');
  r=await call('POST','/api/forum/school-tips',{cat:'坏类',text:'随便写写'},tok(t));
  ok('bad cat blocked',r.status===422);
  r=await call('GET','/api/forum/school-profiles?q='+encodeURIComponent('XX大学'));
  ok('extra school profile with tip',r.d.profiles.some(p=>p.school==='XX大学'&&p.tip_count===1&&p.tips[0].cat==='吃喝'));
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('麻辣香锅'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
