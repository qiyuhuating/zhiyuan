import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {applyRuntimeStateDelta} from "../packages/core/dist/state/state-reducer.js";
const count=24000;
const snapshot={manifest:{schemaVersion:2,language:"zh",lastAppliedChapter:100,projectionVersion:1},currentState:{chapter:100,facts:Array.from({length:count},(_,i)=>({subject:"人物"+i,predicate:"location",object:"城"+(i%30),validFromChapter:1,validUntilChapter:null,sourceChapter:1}))},hooks:{hooks:[]},chapterSummaries:{rows:[]}};
const delta={chapter:101,factOps:{upsert:Array.from({length:600},(_,i)=>({subject:"人物"+(i*37),predicate:"location",object:"新城"+i})),expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]};
const times=[];
for(let i=0;i<13;i++){
 const begin=performance.now(), next=applyRuntimeStateDelta({snapshot,delta});
 times.push(performance.now()-begin);
 assert.equal(next.currentState.facts.length,count+600);
 assert.equal(next.currentState.facts.filter(f=>f.validUntilChapter===100).length,600);
}
times.shift();times.sort((a,b)=>a-b);
console.log(JSON.stringify({facts:count,updates:600,p50Ms:(times[5]+times[6])/2,p95Ms:times[11],rssMiB:process.memoryUsage().rss/1048576}));
