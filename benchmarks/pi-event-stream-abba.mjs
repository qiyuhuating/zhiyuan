import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
if (!process.argv[2] || !global.gc) throw new Error("Usage: node --expose-gc benchmarks/pi-event-stream-abba.mjs <unpatched event-stream.js>");
const {EventStream:Baseline}=await import(pathToFileURL(resolve(process.argv[2])).href);
import {EventStream as Patched} from "../packages/core/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js";
const median = a => { a.sort((a,b)=>a-b); const i=a.length/2; return (a[i-1]+a[i])/2; };
async function verify(Stream) {
  const s=new Stream(x=>x===9,x=>x);
  const iterator=s[Symbol.asyncIterator]();
  const first=iterator.next();
  s.push(0);
  assert.deepEqual(await first,{value:0,done:false});
  for(let i=1;i<=9;i++)s.push(i);
  s.push(10);
  const values=[];
  for await(const x of s)values.push(x);
  assert.deepEqual(values,[1,2,3,4,5,6,7,8,9]);
  assert.equal(await s.result(),9);
  const e=new Stream(()=>false,x=>x);
  const waiting=e[Symbol.asyncIterator]().next();
  e.end(7);
  assert.equal((await waiting).done,true);
  assert.equal(await e.result(),7);
}
async function trial(Stream,n,chunk) {
  const s=new Stream(()=>false,x=>x);
  const iter=s[Symbol.asyncIterator]();
  const start=performance.now();
  for(let p=0;p<n;p+=chunk) {
    const end=Math.min(n,p+chunk);
    for(let i=p;i<end;i++)s.push(i);
    for(let i=p;i<end;i++)assert.equal((await iter.next()).value,i);
  }
  s.end(n);
  assert.equal((await iter.next()).done,true);
  assert.equal(await s.result(),n);
  return performance.now()-start;
}
for(const S of [Baseline,Patched])await verify(S);
for(const [n,chunk] of [[100000,1],[100000,128],[100000,100000]]) {
  const a=[],b=[];
  for(const S of [Baseline,Patched]) await trial(S,2000,128);
  for(const S of [Baseline,Patched,Patched,Baseline,Baseline,Patched,Patched,Baseline]) {
    global.gc();
    (S===Baseline?a:b).push(await trial(S,n,chunk));
  }
  const old=median(a),fresh=median(b);
  console.log(JSON.stringify({events:n,burst:chunk,baselineMs:old,patchedMs:fresh,speedup:old/fresh,baselineSamples:a,patchedSamples:b}));
}
