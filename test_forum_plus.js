'use strict';
const { spawn } = require('child_process');
const port=3222, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
const tok=t=>({'X-Forum-Token':t});
const IMG='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
(async()=>{
 const srv=spawn('node',['server.js'],{cwd:__dirname,env:Object.assign({},process.env,{PORT:String(port),SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'})});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features plus',h.d.features.includes('forum-notices')&&h.d.features.includes('forum-poll')&&h.d.features.includes('forum-custom-stickers'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  async function verify(nick,school,email){await call('POST','/api/forum/verify/start',{nickname:nick,school,edu_email:email});
   const r=await call('POST','/api/forum/verify/confirm',{nickname:nick,school,edu_email:email,code:'123456'});return r.d.verify_token}
  const t1=await verify('小明','XX大学','xm@xx.edu.cn');
  const t2=await verify('阿强','YY中学','aq@yy.edu.cn');
  let r=await call('POST','/api/forum/stickers',{name:'我的图',image_data:IMG},tok(t2));
  ok('add custom sticker',r.status===201); const sid=r.d.sticker_id;
  r=await call('GET','/api/forum/stickers',null,tok(t2));
  ok('list my stickers',r.d.stickers.length===1&&r.d.stickers[0].image_data===IMG);
  r=await call('POST','/api/forum/stickers',{name:'坏图',image_data:'data:text/html;base64,PHNjcmlwdD4='},tok(t2));
  ok('bad sticker rejected',r.status===422);
  r=await call('POST','/api/forum/posts',{scope:'all',title:'食堂还是外卖',text:'@阿强 来投票',poll_options:['食堂','外卖']},tok(t1));
  ok('poll post',r.status===201&&r.d.post.poll.options.length===2); const pid=r.d.post.post_id;
  r=await call('GET','/api/forum/notices',null,tok(t2));
  ok('mention notice',r.d.unread===1&&r.d.notices[0].kind==='mention');
  r=await call('POST','/api/forum/posts/'+pid+'/vote',{option:1},tok(t2));
  ok('vote',r.d.poll.total===1&&r.d.poll.options[1].votes===1&&r.d.my_vote===1);
  r=await call('POST','/api/forum/posts/'+pid+'/vote',{option:0},tok(t2));
  ok('vote change single',r.d.poll.total===1&&r.d.poll.options[0].votes===1);
  r=await call('POST','/api/forum/posts/'+pid+'/vote',{option:0},tok(t2));
  ok('vote cancel',r.d.poll.total===0&&r.d.my_vote===null);
  r=await call('POST','/api/forum/posts/'+pid+'/replies',{text:'食堂便宜',sticker_img:IMG},tok(t2));
  ok('reply custom sticker img',r.status===201&&r.d.reply.sticker_img===IMG); const rid=r.d.reply.review_id;
  r=await call('GET','/api/forum/notices',null,tok(t1));
  ok('reply notice to author',r.d.notices.some(n=>n.kind==='reply'));
  r=await call('POST','/api/forum/posts/'+pid+'/best',{reply_id:rid},tok(t2));
  ok('best only author',r.status===403);
  r=await call('POST','/api/forum/posts/'+pid+'/best',{reply_id:rid},tok(t1));
  ok('best adopted',r.d.best_reply_id===rid);
  r=await call('GET','/api/forum/posts/'+pid);
  ok('thread best+poll exposed',r.d.post.best_reply_id===rid&&r.d.post.poll.total===0);
  r=await call('GET','/api/forum/notices',null,tok(t2));
  ok('best notice',r.d.notices.some(n=>n.kind==='best'));
  r=await call('POST','/api/forum/follow-school',{school:'XX大学'},tok(t2));
  ok('follow school',r.d.following===true);
  r=await call('GET','/api/forum/me',null,tok(t2));
  ok('me follows+unread',r.d.follow_schools.includes('XX大学')&&r.d.unread_notices>=2);
  r=await call('POST','/api/forum/notices/read',{},tok(t2));
  ok('notices read all',r.d.read>=2);
  r=await call('GET','/api/forum/notices',null,tok(t2));
  ok('unread zero',r.d.unread===0);
  r=await call('POST','/api/forum/stickers/'+sid+'/delete',{},tok(t1));
  ok('delete others sticker blocked',r.status===404);
  r=await call('POST','/api/forum/stickers/'+sid+'/delete',{},tok(t2));
  ok('delete my sticker',r.status===200);
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
