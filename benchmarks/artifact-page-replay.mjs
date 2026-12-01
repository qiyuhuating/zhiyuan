import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createReadTool } from '../packages/core/dist/agent/agent-tools.js';
import { createWorkManifest, saveWorkManifest, loadWorkManifest } from '../packages/core/dist/harness/work-store.js';
import { syncWorkSourceArtifacts } from '../packages/core/dist/harness/source-sync.js';
const root = await mkdtemp(join(tmpdir(), 'zhiyuan-page-replay-'));
try {
  await saveWorkManifest(root, createWorkManifest({id:'script',title:'Replay',profileId:'script',language:'zh'}));
  await mkdir(join(root,'works/script/source'),{recursive:true});
  const lines = Array.from({length:20000},(_,i)=>`第${i+1}行：江湖故事，人物关系与伏笔。 Don't forget the evidence.\n`);
  await writeFile(join(root,'works/script/source/script.md'),lines.join(''));
  await syncWorkSourceArtifacts({projectRoot:root,workId:'script',accept:true});
  const artifactId=(await loadWorkManifest(root,'script')).artifacts[0].id;
  const tool=createReadTool(root,{workId:'script'});
  await delay(2100); // File identity must be outside the coarse timestamp window.
  const times=[];
  for(let i=0;i<101;i++){
    const startLine=1+(i*197)%19500;
    const begin=performance.now();
    const result=await tool.execute('replay',{artifactId,startLine,lineCount:100});
    times.push(performance.now()-begin);
    if(result.details.totalLines!==lines.length || !result.content[0].text.startsWith(startLine+'\t'+lines[startLine-1].trimEnd())) throw Error('page mismatch');
  }
  const cold=times.shift();times.sort((a,b)=>a-b);
  console.log(JSON.stringify({coldMs:cold,p50Ms:times[49],p95Ms:times[94],p99Ms:times[98],rssMiB:process.memoryUsage().rss/1048576}));
} finally {await rm(root,{recursive:true,force:true});}
