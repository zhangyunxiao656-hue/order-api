'use strict';
const { spawn } = require('child_process');
const port = 3221, base = 'http://127.0.0.1:' + port;
let pass=0, fail=0;
const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n); c?pass++:fail++};
async function call(m,p,b,ip,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':ip||'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const srv=spawn('node',['server.js'],{cwd:__dirname,env:Object.assign({},process.env,{PORT:String(port),SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'})});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features campus/checkin',h.d.features.includes('forum-campus')&&h.d.features.includes('forum-checkin'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
    const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('小明','XX大学','xm@xx.edu.cn');
  const t2=await verify('阿强','YY中学','aq@yy.edu.cn');
  let r=await call('POST','/api/forum/posts',{scope:'campus',category:'校园',title:'校内帖',text:'同校看'},'9.9.9.9',tok(t1));
  ok('post campus stored school',r.status===201&&r.d.post.scope==='school');
  r=await call('POST','/api/forum/posts',{scope:'lan',title:'宿舍帖',text:'同网看'},'10.1.2.99',tok(t2));
  ok('lan post',r.status===201);
  r=await call('GET','/api/forum/posts?scope=campus&school='+encodeURIComponent('XX大学'),null,'10.1.2.200');
  ok('campus merges school+lan',r.d.posts.length===2&&r.d.total===2);
  r=await call('GET','/api/forum/posts?scope=campus&school='+encodeURIComponent('XX大学'),null,'8.8.8.8');
  ok('campus other net excludes lan',r.d.posts.length===1&&r.d.posts[0].title==='校内帖');
  r=await call('GET','/api/forum/posts?scope=campus&school='+encodeURIComponent('XX大学')+'&category='+encodeURIComponent('学习'),null,'10.1.2.200');
  ok('category filter',r.d.posts.length===0);
  r=await call('GET','/api/forum/posts?scope=all&author=me',null,null,tok(t1));
  ok('author me all scopes',r.d.posts.length===1);
  r=await call('GET','/api/forum/posts?scope=campus&author=me&school='+encodeURIComponent('XX大学'),null,null,tok(t1));
  ok('author me campus',r.d.posts.length===1);
  r=await call('GET','/api/forum/posts?scope=campus&school='+encodeURIComponent('XX大学')+'&limit=1&offset=1',null,'10.1.2.200');
  ok('pagination offset+total',r.d.posts.length===1&&r.d.total===2&&'last_reply_at' in r.d.posts[0]);
  r=await call('POST','/api/forum/checkin',{},null,tok(t1));
  ok('checkin first',r.status===200&&r.d.already===false&&r.d.streak===1&&r.d.level.points>=7);
  r=await call('POST','/api/forum/checkin',{},null,tok(t1));
  ok('checkin dup same day',r.d.already===true&&r.d.total===1);
  r=await call('POST','/api/forum/checkin',{});
  ok('checkin unverified blocked',r.status===401);
  r=await call('GET','/api/forum/me',null,null,tok(t1));
  ok('me checkin state',r.d.checkin.today===true&&r.d.checkin.total===1);
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
