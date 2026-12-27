'use strict';
const { spawn } = require('child_process');
const fs = require('fs'); const path = require('path');
const port=3242, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('features v2+real',h.d.features.includes('library-fill-v2')&&h.d.features.includes('leaderboards-real-v1'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  let r=await call('GET','/api/forum/resources');
  ok('total 53',r.d.resources.length===53);
  ok('original seeds 42',r.d.resources.filter(x=>x.resource_id.startsWith('seed-lib-')).length===42);
  ok('new batch 18 present', ['gaoshu-lower','data-structure','kaoyan-math','business-plan'].every(s=>r.d.resources.some(x=>x.resource_id==='seed-lib-'+s)));
  ok('all zero downloads initially',r.d.resources.every(x=>x.downloads===0));
  // empty leaderboard real caliber before any user/download
  r=await call('GET','/api/forum/leaderboards');
  ok('lb users empty',r.d.users.length===0&&r.d.total_users===0&&r.d.verified_users===0);
  ok('lb downloads empty not zero-ranked',r.d.downloads.length===0&&r.d.official_downloads.length===0&&r.d.total_downloads===0);
  ok('lb counts real',r.d.total_resources===53&&r.d.official_resources===53&&r.d.user_resources===0);
  ok('lb empty hints',/真实已认证 0 人/.test(r.d.users_empty_hint||'')&&/0下载不排名/.test(r.d.downloads_empty_hint||''));
  ok('lb basis',r.d.basis==='real-dedup-downloads-only'&&/不造假/.test(r.d.rule));
  // files on disk
  const dir=path.join(__dirname,'..','site','resources');
  const files=fs.readdirSync(dir).filter(f=>f.endsWith('.md'));
  ok('42 files on disk',files.length===42);
  ok('files substantive + source date',files.every(f=>{const t=fs.readFileSync(path.join(dir,f),'utf8');return Buffer.byteLength(t)>400&&t.includes('2026-12-26')}));
  const dist=path.join(__dirname,'..','site-dist','resources');
  ok('dist has 42 resources',fs.existsSync(dist)&&fs.readdirSync(dist).length===42);
  // real download by verified user -> real count 1, dedup on repeat
  await call('POST','/api/forum/verify/start',{nickname:'资料员二',school:'XX大学',edu_email:'lib2@xx.edu.cn'});
  const v=await call('POST','/api/forum/verify/confirm',{nickname:'资料员二',school:'XX大学',edu_email:'lib2@xx.edu.cn',code:'123456'});
  const tok={'X-Forum-Token':v.d.verify_token};
  r=await call('POST','/api/forum/resources/seed-lib-data-structure/download',{},tok);
  ok('download new seed real count',r.status===200&&r.d.link==='/resources/data-structure.md'&&r.d.downloads===1);
  r=await call('POST','/api/forum/resources/seed-lib-data-structure/download',{},tok);
  ok('repeat download dedup',r.d.downloads===1);
  r=await call('GET','/api/forum/resources?q='+encodeURIComponent('数据结构'));
  ok('resources list shows real downloads',r.d.resources.some(x=>x.resource_id==='seed-lib-data-structure'&&x.downloads===1));
  r=await call('GET','/api/forum/leaderboards');
  ok('lb after real download',r.d.downloads.length===1&&r.d.downloads[0].downloads===1&&r.d.official_downloads.length===1&&r.d.total_downloads===1&&r.d.downloads_empty_hint===null);
  ok('lb verified real count',r.d.verified_users===1&&r.d.total_users===1&&r.d.users.length===1);
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
