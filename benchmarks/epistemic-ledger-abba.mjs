import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const file='packages/core/src/state/epistemic-ledger.ts';
const load=async(s)=>import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(s,{mode:'strip'})).toString('base64'));
const baseline=process.argv[2];
if(!baseline)throw Error('Usage: node benchmarks/epistemic-ledger-abba.mjs <baseline-revision>');
const old=await load(execFileSync('git',['show',baseline+':'+file],{encoding:'utf8'}));
const current=await load(readFileSync(file,'utf8'));
for(const n of [10000,50000]){
 const records=Array.from({length:n},(_,i)=>({holder:{kind:'character',entityId:'h'+(Math.floor(i/1000)%50)},proposition:'Proposition '+(i%1000),propositionId:'p'+(i%1000),sourceChapter:1+Math.floor(i/100),stance:'knows',evidence:'Evidence'}));
 const chapter=Math.ceil(n/100),holder={kind:'character',entityId:'h0'},req=[{entityId:'h0',proposition:'Proposition 0',propositionId:'p0'}];
 for(const [name,invoke] of [['preflight',m=>m.assertPreexistingKnowledge(records,chapter,req)],['localKnowledge',m=>m.localKnowledge(records,holder,chapter)]]){
  assert.deepEqual(invoke(old),invoke(current));
  for(let i=0;i<8;i++){invoke(old);invoke(current);}
  const samples={A:[],B:[]};
  for(let k=0;k<12;k++)for(const v of ['A','B','B','A']){const mod=v==='A'?old:current;for(let j=0;j<2;j++){const start=performance.now();invoke(mod);samples[v].push(performance.now()-start);}}
  const stats=a=>{a.sort((x,y)=>x-y);return Object.fromEntries([50,95,99].map(p=>['p'+p,+a[Math.ceil(a.length*p/100)-1].toFixed(3)]));};
  console.log(JSON.stringify({n,name,samples:samples.A.length,baseline:stats(samples.A),candidate:stats(samples.B)}));
 }
}