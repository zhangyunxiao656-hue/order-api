'use strict';
const { spawn } = require('child_process');
const port=3224, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features school',h.d.features.includes('forum-school-boards')&&h.d.features.includes('forum-top10')&&h.d.features.includes('forum-invite')&&h.d.features.includes('forum-anonymous'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('小明','XX大学','xm@xx.edu.cn');
  const t2=await verify('阿强','XX大学','aq@xx.edu.cn');
  const t3=await verify('小红','YY中学','xh@yy.edu.cn');
  let r=await call('POST','/api/forum/posts',{scope:'campus',category:'二手',title:'出二手高数教材',text:'九成新,校内面交'},tok(t1));
  ok('school category二手',r.status===201&&r.d.post.category==='二手');
  r=await call('POST','/api/forum/posts',{scope:'all',category:'树洞',title:'树洞说一句',text:'今天有点累',anonymous:true},tok(t1));
  ok('anonymous post hides nick',r.status===201&&r.d.post.nickname==='匿名同学'&&r.d.post.author_id===null&&r.d.post.school==='XX大学');
  const anonId=r.d.post.post_id;
  r=await call('GET','/api/forum/posts?scope=all&category='+encodeURIComponent('树洞'));
  ok('category filter树洞',r.d.posts.some(p=>p.post_id===anonId&&p.anonymous));
  r=await call('POST','/api/forum/posts/'+anonId+'/replies',{text:'抱抱,加油'},tok(t2));
  ok('reply tree hole',r.status===201);
  r=await call('GET','/api/forum/top10');
  ok('top10 has posts',r.status===200&&r.d.posts.length>=1&&r.d.posts[0].top_score>=r.d.posts[r.d.posts.length-1].top_score);
  r=await call('GET','/api/forum/invite',null,tok(t1));
  ok('invite code generated',r.status===200&&/^BQ-/.test(r.d.invite_code)&&r.d.link.includes('invite='));
  const code=r.d.invite_code;
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t1));
  ok('self invite blocked',r.status===422);
  r=await call('POST','/api/forum/invite/redeem',{code:'BQ-XXXXXX'},tok(t2));
  ok('bad code blocked',r.status===422);
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t2));
  ok('same school invite bonus20',r.status===200&&r.d.same_school&&r.d.bonus===20);
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t2));
  ok('invite once only',r.status===422);
  r=await call('GET','/api/forum/wallet',null,tok(t2));
  ok('invitee points in wallet',r.d.wallet.points>=20);
  r=await call('GET','/api/forum/invite',null,tok(t1));
  ok('inviter count1',r.d.invite_count===1);
  r=await call('POST','/api/forum/invite/redeem',{code},tok(t3));
  ok('cross school invite bonus10',r.status===200&&!r.d.same_school&&r.d.bonus===10);
  r=await call('GET','/api/reviews');
  ok('reviews not polluted',!JSON.stringify(r.d).includes('树洞说一句'));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
