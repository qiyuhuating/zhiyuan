import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const root=await mkdtemp(join(tmpdir(),'zhiyuan-startup-http-'));
const statics=resolve('packages/studio/dist');
const token='a'.repeat(64);
const baselineDesktop=process.argv[2];
// Compare the eager Studio host and deferred desktop host using fresh processes.
// Run after compiling Core, CLI and the Studio client/server.
const results=[];
try{
 await writeFile(join(root,'inkos.json'),JSON.stringify({name:'fixture',version:'0.1.0',language:'en',llm:{provider:'openai',service:'custom',configSource:'studio',baseUrl:'',model:'',apiFormat:'chat',stream:true}}));
 for(const variant of ['A','B','B','A','B','A','A','B']){
  const mod=variant==='A'?(baselineDesktop??'server.js'):'desktop-server.js',fn=variant==='A'&&!baselineDesktop?'startStudioServer':'startDesktopStudioServer';
  const code=`const m=await import(${JSON.stringify(pathToFileURL(join(statics,'api',mod)).href)});const s=await m.${fn}(${JSON.stringify(root)},0,{staticDir:${JSON.stringify(statics)},desktopSession:{token:${JSON.stringify(token)},initialHash:""}});console.log("PORT "+s.address().port);process.stdin.resume();process.stdin.once("end",()=>{s.closeAllConnections?.();s.close(()=>process.exit(0));});`;
  const t=performance.now(),child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited=once(child,'close');let stderr='';child.stderr.on('data',d=>stderr+=d);
  try{
   const lines=createInterface({input:child.stdout});
   const port=await new Promise((res,rej)=>{const timer=setTimeout(()=>rej(Error('timeout')),15000);lines.on('line',l=>{if(l.startsWith('PORT ')){clearTimeout(timer);res(+l.slice(5));}});child.once('exit',c=>{clearTimeout(timer);rej(Error('exited '+c+' '+stderr));});});
   const listening=performance.now()-t,url='http://127.0.0.1:'+port;
   const start=await fetch(url+'/__zhiyuan/start/'+token);
   const cookie=start.headers.get('set-cookie').split(';')[0];
   const index=await fetch(url,{headers:{cookie}});assert.equal(index.status,200);
   const html=await index.text(),asset=html.match(/src="(\/assets\/[^"]+\.js)"/)[1];
   const js=await fetch(url+asset,{headers:{cookie}});assert.equal(js.status,200);await js.arrayBuffer();
   const staticReady=performance.now()-t;
   const [project,books]=await Promise.all(['/api/v1/project','/api/v1/books','/api/v1/works','/api/v1/sessions','/api/v1/interactive-films','/api/v1/services','/api/v1/daemon'].map(async p=>{const r=await fetch(url+p,{headers:{cookie}});assert.equal(r.status,200);return r.json()}));
   assert.equal(project.name,'fixture');assert.equal(books.books.length,0);
   const row={variant,listeningMs:listening,staticReadyMs:staticReady,apiReadyMs:performance.now()-t};
   results.push(row);console.log(JSON.stringify(row));
  }finally{child.stdin.end();await exited;}
 }
 const med=xs=>xs.sort((a,b)=>a-b).slice(1,3).reduce((a,b)=>a+b,0)/2;
 for(const variant of ['A','B'])console.log(JSON.stringify({variant,median:Object.fromEntries(['listeningMs','staticReadyMs','apiReadyMs'].map(k=>[k,med(results.filter(r=>r.variant===variant).map(r=>r[k]))]))}));
}finally{await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
