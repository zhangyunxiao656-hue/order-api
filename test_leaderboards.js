'use strict';
const { spawn } = require('child_process');
const port=3241, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('health feature',h.d.features.includes('forum-leaderboards'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('榜一同学','甲乙大学','a@jia.edu.cn');
  const t2=await verify('刷帖同学','丙丁大学','b@yi.edu.cn');
  const t3=await verify('下载同学','戊己大学','c@bing.edu.cn');
  ok('verify tokens',Boolean(t1&&t2&&t3));
  // 刷帖同学一天发8帖: 防刷分只计3帖=15, 原始积分含8帖
  // 榜一: 签到+2, 学完12课+36, 发2帖+10, 分享资料
  await call('POST','/api/forum/checkin',{},tok(t1));
  const learn=await call('GET','/api/forum/learn',null,tok(t1));
  for(const l of learn.d.lessons) await call('POST','/api/forum/learn/'+l.id+'/done',{},tok(t1));
  for(let i=0;i<2;i++) await call('POST','/api/forum/posts',{scope:'all',category:'学习',title:'好帖'+i,text:'认真内容'+i},tok(t1));
  let r=await call('POST','/api/forum/resources',{title:'高数真题整理',cat:'真题',subject:'高数',desc:'期末真题与解析',link:'https://example.com/gs',cost:0},tok(t1));
  const rid=r.d.resource.resource_id; ok('share resource',r.status===201);
  for(let i=0;i<8;i++) await call('POST','/api/forum/posts',{scope:'all',category:'学习',title:'刷帖'+i,text:'内容'+i},tok(t2));
  // 下载: t2,t3 各下一次 + t3 重复下 + 作者自己下 -> 去重=2
  await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t2));
  await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t3));
  await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t3));
  await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t1));
  // 官方种子资料下载去重计数
  r=await call('GET','/api/forum/resources');
  const seed=r.d.resources.find(x=>x.seed);
  await call('POST','/api/forum/resources/'+seed.resource_id+'/download',{},tok(t2));
  await call('POST','/api/forum/resources/'+seed.resource_id+'/download',{},tok(t2));
  await call('POST','/api/forum/resources/'+seed.resource_id+'/download',{},tok(t3));

  r=await call('GET','/api/forum/leaderboards');
  ok('leaderboards 200',r.status===200&&Array.isArray(r.d.users)&&Array.isArray(r.d.downloads));
  ok('users ranked with fields',r.d.users.length===3&&r.d.users[0].rank===1&&'points' in r.d.users[0]&&'level' in r.d.users[0]&&'posts' in r.d.users[0]&&'school' in r.d.users[0]);
  const spammer=r.d.users.find(u=>u.nickname==='刷帖同学');
  ok('anti-brush daily post cap',spammer&&spammer.posts>3&&spammer.score===15);
  ok('top user is learner',r.d.users[0].nickname==='榜一同学'&&r.d.users[0].points>r.d.users[1].points);
  ok('no official/visitor in user rank',!r.d.users.some(u=>u.nickname==='宝库官方'||!u.school));
  ok('no private fields leaked',!JSON.stringify(r.d.users).includes('verify_id')&&!JSON.stringify(r.d).includes('token'));
  const dl=r.d.downloads.find(x=>x.resource_id===rid);
  ok('download dedup + self excluded',dl&&dl.downloads===2&&dl.unique_downloads===2);
  const seedDl=r.d.downloads.find(x=>x.resource_id===seed.resource_id);
  ok('seed download counted dedup',seedDl&&seedDl.downloads===2);
  ok('downloads sorted desc',r.d.downloads.every((x,i,a)=>i===0||a[i-1].downloads>=x.downloads));
  ok('rule text present',typeof r.d.rule==='string'&&r.d.rule.includes('防刷'));
  r=await call('GET','/api/forum/leaderboards',null,tok(t2));
  ok('me rank returned',r.d.me&&r.d.me.total===3&&r.d.me.rank>=2);
  r=await call('GET','/api/forum/schools');
  ok('school rank retained',r.status===200&&r.d.schools.length>=2&&r.d.schools[0].posts>=2);
  r=await call('GET','/api/forum/top10');
  ok('top10 retained',r.status===200&&r.d.posts.length>0);
 } finally { srv.kill(); }
 console.log(pass+'/'+(pass+fail)); process.exit(fail?1:0);
})();
