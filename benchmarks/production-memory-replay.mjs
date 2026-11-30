import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { createInitialRuntimeState, saveRuntimeStateSnapshot, loadRuntimeStateSnapshot } from "../packages/core/dist/state/runtime-state-store.js";
import { applyRuntimeStateDelta } from "../packages/core/dist/state/state-reducer.js";
import { StoryFactGraph } from "../packages/core/dist/state/story-identity.js";
import { prepareMemorySelection } from "../packages/core/dist/utils/memory-retrieval.js";
import { closeStorySearchWorker } from "../packages/core/dist/retrieval/story-search.js";
import { HookDependencyIndex } from "../packages/core/dist/state/hook-graph.js";

const root=await mkdtemp(join(tmpdir(),"zhiyuan-production-replay-"));
const samples=[], retrieval=[], checkpoints=[];
const natural=process.argv.includes('--natural');
const loop=monitorEventLoopDelay({resolution:1});
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)];
const stat=values=>({p50Ms:percentile(values,.5),p95Ms:percentile(values,.95),p99Ms:percentile(values,.99),maxMs:Math.max(...values)});
try {
  let snapshot=await createInitialRuntimeState({bookDir:root,language:"zh"});
  loop.enable();
  const started=performance.now();
  for(let n=1;n<=1000;n++){
    const person=(n-1)%50, name="人物"+person, id="person-"+person, room="房间"+n;
    const entityOps=n<=50?[{id,kind:"character",name,evidence:name+"出现在"+room,aliases:[]}]:n<=100?[{id,kind:"character",name,evidence:name+"使用别名",aliases:[{name:"代号"+person,evidence:name+"又称代号"+person}]}]:[];
    const upsert=n%10===1?[{hookId:"hook-"+n,startChapter:n,lastAdvancedChapter:n,type:"mystery",status:"open",expectedPayoff:"证据"+n,notes:"原始证据 "+n,...(n>10?{dependsOn:["hook-"+(n-10)]}:{})}]:[];
    const resolve=n%10===0?["hook-"+(n-9)]:[];
    const begin=performance.now();
    snapshot=applyRuntimeStateDelta({snapshot,delta:{chapter:n,entityOps,
      factOps:{upsert:[{subject:n>100?"代号"+person:name,subjectId:id,predicate:"位置",object:room}],expire:[]},
      hookOps:{upsert,resolve,mention:[],defer:[]},newHookCandidates:[],
      chapterSummary:{chapter:n,title:"章节"+n,characters:name,events:"独立证据"+n+" "+name+"到达"+room,stateChanges:room,hookActivity:resolve.join(","),mood:"suspense",chapterType:"scene"}}});
    samples.push(performance.now()-begin);
    if(n%10===0){
      const start=performance.now();
      const pick=await prepareMemorySelection({bookDir:root,chapterNumber:n+1,goal:"独立证据"+n,state:snapshot});
      const result=await pick(async req=>req.candidates.filter(c=>c.id==="summary:"+n).map(c=>c.id));
      assert.equal(result.summaries.some(row=>row.chapter===n),true);
      assert.equal(result.lookupSummaries.length,n);
      assert.equal(result.retrievalTrace.candidates.length,n);
      retrieval.push(performance.now()-start);
    }
    if(n%100===0){
      await saveRuntimeStateSnapshot(root,snapshot);
      assert.deepEqual(await loadRuntimeStateSnapshot(root),snapshot);
      snapshot=await loadRuntimeStateSnapshot(root);
      if(!natural)global.gc?.();
      const graph=new StoryFactGraph(snapshot.currentState);
      assert.equal(graph.identities.resolve("代号0",n).length,1);
      assert.equal(graph.relations("person-0",n).length,1);
      assert.equal(graph.relations("person-0",1)[0]?.object,"房间1");
      assert.equal(snapshot.currentState.entities.length,50);
      assert.equal(snapshot.currentState.facts.length,n);
      assert.equal(snapshot.hooks.hooks.filter(h=>h.status==="resolved").length,n/10);
      assert.equal(new HookDependencyIndex(snapshot.hooks.hooks).issues.length,0);
      const mem=process.memoryUsage();
      checkpoints.push({chapter:n,rssMiB:mem.rss/1048576,heapMiB:mem.heapUsed/1048576});
    }
    // Allow actual event-loop measurement, rather than a blocked synchronous loop.
    if(natural||n%5===0)await new Promise(resolve=>setImmediate(resolve));
  }
  loop.disable();
  console.log(JSON.stringify({chapters:1000,mode:natural?'natural-gc-per-chapter-yield':'forced-gc-batch-yield',elapsedMs:performance.now()-started,settlement:stat(samples),retrieval:stat(retrieval),checkpoints,loopP99Ms:loop.percentile(99)/1e6,
    retainedFacts:snapshot.currentState.facts.length,entities:snapshot.currentState.entities.length,resolvedHooks:snapshot.hooks.hooks.length,summaryRows:snapshot.chapterSummaries.rows.length},null,2));
}finally{loop.disable();await closeStorySearchWorker();await rm(root,{recursive:true,force:true});}
