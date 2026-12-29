'use strict';
const { spawn } = require('child_process');
const port=3223, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port), FREE_WEEK_END:'2020-01-01T00:00:00+08:00',ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features library',h.d.features.includes('forum-resources')&&h.d.features.includes('forum-learn')&&h.d.features.includes('forum-badges')&&h.d.features.includes('forum-points-discount'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('小明','XX大学','xm@xx.edu.cn');
  const t2=await verify('阿强','YY中学','aq@yy.edu.cn');
  let r=await call('GET','/api/forum/resources');
  ok('seed resources public',r.d.resources.length>=3&&r.d.resources[0].link);
  r=await call('POST','/api/forum/resources',{title:'高数复习提纲',cat:'笔记',subject:'高数',desc:'期末重点整理',link:'https://example.com/a',cost:10});
  ok('unverified share blocked',r.status===401);
  r=await call('POST','/api/forum/resources',{title:'高数复习提纲',cat:'笔记',subject:'高数',desc:'期末重点整理',link:'https://example.com/a',cost:10},tok(t1));
  ok('share resource +points',r.status===201&&r.d.resource.unlocked); const rid=r.d.resource.resource_id;
  r=await call('GET','/api/forum/resources?q='+encodeURIComponent('高数'),null,tok(t2));
  const found=r.d.resources.find(x=>x.resource_id===rid);
  ok('trial free link visible',found&&found.link==='https://example.com/a'&&found.cost===10&&found.trial_free===true);
  r=await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t2));
  ok('trial download free no points',r.status===200&&r.d.charged===0&&r.d.trial_free===true);
  await call('POST','/api/forum/checkin',{},tok(t2));
  r=await call('GET','/api/forum/learn',null,tok(t2));
  ok('learn daily+list',Boolean(r.d.daily)&&r.d.lessons.length===12);
  for(const l of r.d.lessons.slice(0,4)) await call('POST','/api/forum/learn/'+l.id+'/done',{},tok(t2));
  r=await call('POST','/api/forum/learn/learn-resume/done',{},tok(t2));
  ok('learn done dedup',r.d.already===true);
  r=await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t2));
  ok('trial unlock download charged0',r.status===200&&r.d.charged===0&&r.d.link==='https://example.com/a');
  r=await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t2));
  ok('second download free',r.d.charged===0);
  r=await call('POST','/api/forum/resources/'+rid+'/like',{},tok(t2));
  ok('resource like',r.d.liked===true&&r.d.likes===1);
  // user1 earn >=100: checkin2 + learn36 + 5 resources50 + 3 posts15 + download/like bonus
  await call('POST','/api/forum/checkin',{},tok(t1));
  r=await call('GET','/api/forum/learn',null,tok(t1));
  for(const l of r.d.lessons) await call('POST','/api/forum/learn/'+l.id+'/done',{},tok(t1));
  for(let i=0;i<4;i++) await call('POST','/api/forum/resources',{title:'资料分享第'+i+'份',cat:'模板',subject:'通用',desc:'模板资料介绍',link:'https://example.com/'+i,cost:0},tok(t1));
  for(let i=0;i<3;i++) await call('POST','/api/forum/posts',{scope:'all',category:'学习',title:'学习打卡'+i,text:'今天学了高数'},tok(t1));
  r=await call('GET','/api/forum/wallet',null,tok(t1));
  ok('wallet balance>=100',r.d.wallet.balance>=100);
  ok('badges got',r.d.badges.find(b=>b.id==='resource5').got&&r.d.badges.find(b=>b.id==='learn5').got&&r.d.badges.find(b=>b.id==='points100').got);
  const balBefore=r.d.wallet.balance;
  r=await call('POST','/api/forum/redeem',{yuan:1},tok(t1));
  ok('redeem 1yuan coupon',r.status===201&&/^BK-/.test(r.d.coupon.code)&&r.d.balance===balBefore-100);
  const code=r.d.coupon.code;
  r=await call('POST','/api/forum/redeem',{yuan:10},tok(t2));
  ok('redeem insufficient blocked',r.status===422);
  // coupon applies at quote, once
  const reg=await call('POST','/api/auth/register',{email:'c@test.com',password:'password1'});
  const auth={Authorization:'Bearer '+reg.d.token};
  const o=await call('POST','/api/orders',{subject:'简历',contact:'c@test.com',requirements:'做一份简历成品,突出实习经历和项目成果,交付Word和PDF',service_type:'简历制作',client_key:'ck-lib-1'},auth);
  const admin={'X-Admin-Token':'test-admin'};
  r=await call('POST','/api/orders/'+o.d.order_id+'/quote',{amount:20,stage:'balance',coupon_code:code},admin);
  ok('quote coupon -1',r.status===200&&r.d.order.quote_amount===19);
  const o2=await call('POST','/api/orders',{subject:'PPT',contact:'c@test.com',requirements:'做一份PPT成品,汇报用十页左右,数据图表齐全交付源文件',service_type:'PPT制作',client_key:'ck-lib-2'},auth);
  r=await call('POST','/api/orders/'+o2.d.order_id+'/quote',{amount:30,stage:'balance',coupon_code:code},admin);
  ok('coupon reuse blocked',r.status===422);
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('高数复习提纲'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
