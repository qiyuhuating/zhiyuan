import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { prepareMemorySelection } from '../packages/core/dist/utils/memory-retrieval.js';
const bookDir=await mkdtemp(join(tmpdir(),'zhiyuan-story-index-'));
try {
  await mkdir(join(bookDir,'story'),{recursive:true});
  const rows=Array.from({length:256},(_,i)=>({chapter:i+1,title:'Chapter '+(i+1),characters:'林月 周衍',events:'林月找到了旧账册和失踪导师留下的信。'.repeat(70),stateChanges:'Evidence '+i,hookActivity:'',mood:'suspense',chapterType:'scene'}));
  const read=async()=> {
    const selection=await prepareMemorySelection({bookDir,chapterNumber:257,goal:'旧账册 林月',state:{hooks:{hooks:[]},chapterSummaries:{rows}}});
    const result=await selection(async request=>request.candidates.slice(0,5).map(c=>c.id));
    if(result.lookupSummaries.length!==rows.length||result.retrievalTrace.candidates.length!==rows.length)throw Error('candidate mismatch');
  };
  await read();
  const unchanged=[],changed=[];
  for(let i=0;i<40;i++){
    let start=performance.now();await read();unchanged.push(performance.now()-start);
    rows[i]={...rows[i],stateChanges:'Revised evidence '+i};
    start=performance.now();await read();changed.push(performance.now()-start);
  }
  const stats=values=>{values.sort((a,b)=>a-b);return {p50:values[19],p95:values[37]}};
  console.log(JSON.stringify({documents:rows.length,unchangedMs:stats(unchanged),oneChangedMs:stats(changed),rssMiB:process.memoryUsage().rss/1048576}));
}finally{await rm(bookDir,{recursive:true,force:true});}
