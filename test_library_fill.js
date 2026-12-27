'use strict';
const { spawn } = require('child_process');
const fs = require('fs'); const path = require('path');
const port=3231, base='http://127.0.0.1:'+port;
let pass=0,fail=0; const ok=(n,c)=>{console.log((c?'PASS ':'FAIL ')+n);c?pass++:fail++};
async function call(m,p,b,h){const r=await fetch(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json','X-Forwarded-For':'1.2.3.4'},h||{}),body:b?JSON.stringify(b):undefined});return{status:r.status,d:await r.json().catch(()=>({}))}}
(async()=>{
 const env=Object.assign({},process.env,{PORT:String(port),ADMIN_TOKEN:'test-admin',FORUM_TEST_CODE:'123456'});
 delete env.SUPABASE_URL; delete env.SUPABASE_SERVICE_ROLE_KEY;
 const srv=spawn('node',['server.js'],{cwd:__dirname,env});
 try{
  for(let i=0;i<50;i++){try{const h=await call('GET','/health');if(h.d.ok){ok('feature library-fill-v1',h.d.features.includes('library-fill-v1'));break}}catch(e){}await new Promise(r=>setTimeout(r,100))}
  let r=await call('GET','/api/forum/resources');
  ok('total >=53',r.d.resources.length>=53);
  const cats={}; r.d.resources.forEach(x=>cats[x.cat]=(cats[x.cat]||0)+1);
  console.log('cats',JSON.stringify(cats));
  ok('cats >=5',Object.keys(cats).length>=5);
  ok('original seeds >=42',r.d.resources.filter(x=>x.resource_id.startsWith('seed-lib-')).length>=42);
  ok('external seeds 8',r.d.resources.filter(x=>x.resource_id.startsWith('seed-ext-')).length===8);
  ok('all links present',r.d.resources.every(x=>x.link));
  r=await call('GET','/api/forum/resources?cat='+encodeURIComponent('模板'));
  ok('cat filter template',r.d.resources.length>=3&&r.d.resources.every(x=>x.cat==='模板'));
  r=await call('GET','/api/forum/resources?q='+encodeURIComponent('考研'));
  ok('search kaoyan',r.d.resources.some(x=>x.title.includes('考研')));
  r=await call('GET','/api/forum/resources?q='+encodeURIComponent('Excel'));
  ok('search excel',r.d.resources.some(x=>x.title.includes('Excel')));
  // local files exist and non-trivial
  const dir=path.join(__dirname,'..','site','resources');
  const files=fs.readdirSync(dir).filter(f=>f.endsWith('.md'));
  ok('>=42 files on disk',files.length>=42);
  ok('files substantive >300B',files.every(f=>fs.statSync(path.join(dir,f)).size>300));
  const dist=path.join(__dirname,'..','site-dist','resources');
  ok('dist has resources',fs.existsSync(dist)&&fs.readdirSync(dist).length>=42);
  // download seed as verified user
  await call('POST','/api/forum/verify/start',{nickname:'资料员',school:'XX大学',edu_email:'lib@xx.edu.cn'});
  const v=await call('POST','/api/forum/verify/confirm',{nickname:'资料员',school:'XX大学',edu_email:'lib@xx.edu.cn',code:'123456'});
  const tok={'X-Forum-Token':v.d.verify_token};
  r=await call('POST','/api/forum/resources/seed-lib-resume-template/download',{},tok);
  ok('download seed link',r.status===200&&r.d.link==='/resources/resume-template.md'&&r.d.charged===0);
  r=await call('POST','/api/forum/resources/seed-ext-yz/download',{},tok);
  ok('download external link',r.status===200&&/^https:\/\//.test(r.d.link));
 }finally{srv.kill()}
 console.log(fail?'FAILURES '+fail:'ALL PASS '+pass);process.exit(fail?1:0);
})();
