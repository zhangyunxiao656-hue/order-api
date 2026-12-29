'use strict';
const { spawn } = require('child_process');
const port=3231, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
const daysTo=iso=>Math.round((Date.parse(iso)-Date.now())/86400000);
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port), FREE_WEEK_END:'2020-01-01T00:00:00+08:00',ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  let health;
  for(let i=0;i<50;i++){try{health=await call('GET','/health');if(health.d.ok)break}catch(e){}await new Promise(r=>setTimeout(r,100))}
  ok('features free-week',health.d.features.includes('forum-free-week')&&health.d.features.includes('forum-invite-trial')&&health.d.features.includes('new-user-coupon'));
  let r=await call('GET','/api/forum/activity');
  ok('activity public',r.d.ok&&r.d.trial_days===7&&r.d.coupon_yuan===5&&r.d.invite_extend_days===7);
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   return call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'})}
  const v1=await verify('小明','XX大学','xm@xx.edu.cn'); const t1=v1.d.verify_token;
  ok('new user trial on verify',v1.status===201&&v1.d.trial.active&&v1.d.trial.days_left===7&&/^BK-/.test(v1.d.trial.coupon_code));
  ok('trial until ~7d',daysTo(v1.d.trial.trial_until)===7);
  r=await call('GET','/api/forum/trial',null,tok(t1));
  ok('trial endpoint',r.d.trial.active&&r.d.trial.days_left===7);
  r=await call('GET','/api/forum/trial');
  ok('trial unverified blocked',r.status===401);
  r=await call('GET','/api/forum/wallet',null,tok(t1));
  ok('wallet trial+5yuan coupon',r.d.wallet.trial.active&&r.d.wallet.coupons.some(c=>c.yuan===5&&!c.used&&c.source==='new_user_free_week'));
  const coupon5=r.d.wallet.coupons.find(c=>c.yuan===5).code;
  // paid resource free during trial
  const v2=await verify('阿强','XX大学','aq@xx.edu.cn'); const t2=v2.d.verify_token;
  r=await call('POST','/api/forum/resources',{title:'高数复习提纲',cat:'笔记',subject:'高数',desc:'期末重点整理',link:'https://example.com/a',cost:10},tok(t1));
  const rid=r.d.resource.resource_id; ok('share paid resource',r.status===201);
  r=await call('GET','/api/forum/resources?q='+encodeURIComponent('高数'),null,tok(t2));
  const found=r.d.resources.find(x=>x.resource_id===rid);
  ok('trial sees link+trial_free',found&&found.link==='https://example.com/a'&&found.trial_free===true&&found.unlocked===true);
  r=await call('POST','/api/forum/resources/'+rid+'/download',{},tok(t2));
  ok('trial download charged 0',r.status===200&&r.d.charged===0&&r.d.trial_free===true&&r.d.link==='https://example.com/a');
  // invite: t1 invites t2 -> inviter +7d (7->14), points both
  r=await call('GET','/api/forum/invite',null,tok(t1));
  ok('invite code+trial',/^BQ-/.test(r.d.invite_code)&&r.d.trial.days_left===7);
  const code=r.d.invite_code;
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t2));
  ok('redeem ok same school',r.status===200&&r.d.same_school===true&&r.d.bonus===20);
  ok('inviter extended to ~14d',daysTo(r.d.inviter_trial_until)===14);
  r=await call('GET','/api/forum/trial',null,tok(t1));
  ok('inviter days_left 14',r.d.trial.days_left===14);
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t2));
  ok('redeem twice blocked',r.status===422);
  r=await call('POST','/api/forum/invite/redeem',{code:'BQ-XXXXXX'},tok(t1));
  ok('bad code blocked',r.status===422);
  // activity counts
  r=await call('GET','/api/forum/activity');
  ok('activity active users=2',r.d.trial_active_users===2);
  // seed post present
  r=await call('GET','/api/forum/posts?scope=all');
  ok('seed free-week post pinned',r.d.posts.some(p=>p.post_id==='seed-free-week'&&p.pinned));
  // 5yuan coupon applies at quote once
  const reg=await call('POST','/api/auth/register',{email:'fw@test.com',password:'password1'});
  const auth={Authorization:'Bearer '+reg.d.token};
  const o=await call('POST','/api/orders',{subject:'简历',contact:'fw@test.com',requirements:'做一份简历成品,突出实习经历和项目成果,交付Word和PDF',service_type:'简历制作',client_key:'ck-fw-1'},auth);
  const admin={'X-Admin-Token':'test-admin'};
  r=await call('POST','/api/orders/'+o.d.order_id+'/quote',{amount:20,stage:'balance',coupon_code:coupon5},admin);
  ok('new-user 5yuan coupon quote 20 cap20% ->16 applied4',r.status===200&&r.d.order.quote_amount===16&&r.d.coupon.applied_yuan===4&&r.d.coupon.cap_yuan===4);
  const o2=await call('POST','/api/orders',{subject:'PPT',contact:'fw@test.com',requirements:'做一份PPT成品,汇报用十页左右,数据图表齐全交付源文件',service_type:'PPT制作',client_key:'ck-fw-2'},auth);
  r=await call('POST','/api/orders/'+o2.d.order_id+'/quote',{amount:30,stage:'balance',coupon_code:coupon5},admin);
  ok('coupon reuse blocked',r.status===422);
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('高数复习提纲'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
