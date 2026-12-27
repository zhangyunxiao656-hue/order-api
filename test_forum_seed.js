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
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('health seed feature',h.d.features.includes('forum-seed-posts'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  let r=await call('GET','/api/forum/posts?scope=all&limit=100');
  const seeds=r.d.posts.filter(p=>p.seed);
  ok('13 official seed posts in hall',seeds.length===13&&r.d.total>=13);
  ok('seeds labeled official not school',seeds.every(p=>p.nickname==='宝库官方'&&p.school==='宝库官方'));
  ok('pinned free-week+welcome first',r.d.posts[0].post_id==='seed-free-week'&&r.d.posts[1].post_id==='seed-welcome'&&r.d.posts[0].pinned);
  ok('categories spread',new Set(seeds.map(p=>p.category)).size>=10);
  r=await call('GET','/api/forum/posts?scope=campus&school='+encodeURIComponent('XX大学'));
  ok('seeds not in campus',!r.d.posts.some(p=>p.seed));
  r=await call('GET','/api/forum/posts?scope=all&category='+encodeURIComponent('树洞'));
  ok('category filter seed',r.d.posts.some(p=>p.post_id==='seed-treehole'));
  r=await call('GET','/api/forum/posts/seed-welcome');
  ok('seed detail opens',r.status===200&&r.d.post.seed&&/欢迎来到宝库论坛/.test(r.d.post.title)&&r.d.replies.length===0);
  // verified user replies / likes / bookmarks seed
  await call('POST','/api/forum/verify/start',{nickname:'同学甲',school:'XX大学',edu_email:'a@xx.edu.cn'});
  r=await call('POST','/api/forum/verify/confirm',{nickname:'同学甲',school:'XX大学',edu_email:'a@xx.edu.cn',code:'123456'});
  const t=r.d.verify_token; ok('verify for reply',Boolean(t));
  r=await call('POST','/api/forum/posts/seed-welcome/replies',{text:'XX大学报到,想找考研资料'},tok(t));
  ok('reply to seed',r.status===201);
  r=await call('GET','/api/forum/posts/seed-welcome');
  ok('seed reply visible+count',r.d.replies.length===1&&r.d.post.reply_count===1);
  r=await call('POST','/api/forum/posts/seed-welcome/like',{},tok(t));
  ok('like seed persisted toggle on',r.status===200&&r.d.likes===1&&r.d.liked===true);
  r=await call('GET','/api/forum/posts?scope=all&limit=100');
  ok('seed like in list',r.d.posts.find(p=>p.post_id==='seed-welcome').likes===1);
  r=await call('POST','/api/forum/posts/seed-welcome/like',{},tok(t));
  ok('like seed toggle off',r.d.likes===0&&r.d.liked===false);
  r=await call('POST','/api/forum/posts/seed-verify/bookmark',{},tok(t));
  ok('bookmark seed',r.status===200&&r.d.bookmarked===true);
  r=await call('GET','/api/forum/bookmarks',null,tok(t));
  ok('bookmark list has seed',r.d.posts.some(p=>p.post_id==='seed-verify'));
  r=await call('GET','/api/forum/top10');
  ok('top10 not empty with seeds',r.d.posts.length>=1);
  r=await call('GET','/api/forum/schools');
  ok('official not in school ranking',!JSON.stringify(r.d).includes('宝库官方'));
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('欢迎来到宝库论坛'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
