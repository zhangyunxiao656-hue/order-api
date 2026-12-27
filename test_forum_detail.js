'use strict';
const { spawn } = require('child_process');
const port=3226, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features detail',h.d.features.includes('forum-levels-v2')&&h.d.features.includes('forum-badge-progress'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  let r=await call('GET','/api/forum/levels');
  ok('levels ladder 10',r.status===200&&r.d.levels.length===10&&r.d.levels[9].level===10&&r.d.levels[9].need===3200);
  ok('levels old thresholds kept',r.d.levels[1].need===20&&r.d.levels[4].need===400);
  ok('earn rules listed',r.d.earn.length>=8&&r.d.earn.some(e=>e.action==='每日签到'&&e.points===2));
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const v=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return v.d.verify_token}
  const t1=await verify('细节君','XX大学','detail@xx.edu.cn');
  r=await call('GET','/api/forum/me',null,tok(t1));
  ok('level progress fields',r.d.level.level===1&&r.d.level.progress===0&&r.d.level.next.level===2&&r.d.level.next.points_to_next===20);
  ok('breakdown present',r.d.level.breakdown&&r.d.level.breakdown.posts===0);
  await call('POST','/api/forum/posts',{scope:'all',category:'交流',title:'细节优化帖',text:'正文'},tok(t1));
  await call('POST','/api/forum/checkin',{},tok(t1));
  r=await call('GET','/api/forum/me',null,tok(t1));
  ok('points post5+checkin2=7',r.d.level.points===7&&r.d.level.breakdown.posts===5&&r.d.level.breakdown.checkin===2);
  ok('progress 35pct to lv2',r.d.level.progress===35&&r.d.level.next.points_to_next===13);
  r=await call('GET','/api/forum/wallet',null,tok(t1));
  ok('badges 16 with progress',r.d.badges.length===16&&r.d.badges.every(b=>typeof b.current==='number'&&typeof b.target==='number'));
  const fp=r.d.badges.find(b=>b.id==='first-post'), p10=r.d.badges.find(b=>b.id==='posts10');
  ok('badge progress values',fp.got&&fp.current===1&&!p10.got&&p10.current===1&&p10.target===10);
  ok('new badges exist',r.d.badges.some(b=>b.id==='essence1')&&r.d.badges.some(b=>b.id==='invite10')&&r.d.badges.some(b=>b.id==='level5'));
 }finally{srv.kill()}
 console.log(pass+'/'+(pass+fail));process.exit(fail?1:0);
})();
