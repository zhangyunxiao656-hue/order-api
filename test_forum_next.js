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
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features next',h.d.features.includes('forum-activities')&&h.d.features.includes('forum-post-status')&&h.d.features.includes('forum-follow-notice')&&h.d.features.includes('forum-invite-ladder'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('卖家','XX大学','seller@xx.edu.cn');
  const t2=await verify('买家','XX大学','buyer@xx.edu.cn');
  const t3=await verify('关注者','YY中学','fan@yy.edu.cn');
  let r=await call('GET','/api/forum/activities');
  ok('activities 7 days one today',r.status===200&&r.d.activities.length===7&&r.d.activities.filter(a=>a.is_today).length===1);
  r=await call('POST','/api/forum/follow-school',{school:'XX大学'},tok(t3));
  ok('follow school',r.status===200&&r.d.following);
  r=await call('POST','/api/forum/posts',{scope:'all',category:'二手',title:'出自行车一辆',text:'校内面交',price:300},tok(t1));
  ok('secondhand price',r.status===201&&r.d.post.price===300&&r.d.post.post_status==='open');
  const pid=r.d.post.post_id;
  r=await call('GET','/api/forum/notices',null,tok(t3));
  ok('follow school new post notice',r.d.notices.some(n=>n.kind==='follow_school'&&n.post_id===pid));
  r=await call('POST','/api/forum/posts/'+pid+'/status',{status:'sold'},tok(t2));
  ok('non-author status blocked',r.status===403);
  r=await call('POST','/api/forum/posts/'+pid+'/status',{status:'sold'},tok(t1));
  ok('author marks sold',r.status===200&&r.d.post_status==='sold');
  r=await call('GET','/api/forum/posts/'+pid);
  ok('sold visible',r.d.post.post_status==='sold');
  r=await call('POST','/api/forum/posts/'+pid+'/status',{status:'bad'},tok(t1));
  ok('bad status blocked',r.status===422);
  // ladder: t1 invites 3 people, 3rd triggers +10 ladder
  r=await call('GET','/api/forum/invite',null,tok(t1)); const code=r.d.invite_code;
  ok('invite rule ladder',/阶梯/.test(r.d.rule));
  const toks=[];
  for(let i=0;i<3;i++){toks.push(await verify('新人'+i,'XX大学','new'+i+'@xx.edu.cn'))}
  let last=null;
  for(const t of toks){last=await call('POST','/api/forum/invite/redeem',{code},tok(t))}
  ok('ladder bonus at 3 invites',last.status===200&&last.d.ladder_bonus===10);
  r=await call('GET','/api/forum/invite',null,tok(t1));
  ok('invite count 3',r.d.invite_count===3);
  r=await call('POST','/api/forum/checkin',{},tok(t1));
  const c1=r.d.already; r=await call('POST','/api/forum/checkin',{},tok(t1));
  ok('checkin dedupe',r.status===200&&r.d.already===true);
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('出自行车'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
