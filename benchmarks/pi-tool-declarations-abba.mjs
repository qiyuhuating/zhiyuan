import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {getToolStateChanges as optimized, toToolDeclaration, getCurrentSystemMessage} from "../packages/core/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js";
if (!process.argv[2] || !global.gc) throw new Error("Usage: node --expose-gc benchmarks/pi-tool-declarations-abba.mjs <upstream transcript.js>");
const {getToolStateChanges:baseline,getCurrentSystemMessage:oldSystem}=await import(pathToFileURL(resolve(process.argv[2])).href);
const current=Array.from({length:80},(_,i)=>({name:"tool_"+i,description:"Read structured evidence and return revision identifiers.",parameters:{type:"object",properties:Object.fromEntries(Array.from({length:20},(_,j)=>["field_"+j,{type:"string",description:"Input field "+j,enum:["a","b","c"]}])),required:["field_0"]}}));
const previous=current.map(toToolDeclaration);
const changed=current.map((t,i)=>i===4?{...t,description:"changed"}:i===6?{...t,parameters:{type:"object",properties:{n:{type:"integer"}}}}:t).slice(1);
changed.push({name:"new",description:"new",parameters:{type:"object"}});
for(const [a,b] of [[previous,current],[previous,changed],[previous,[]],[[],current],[[previous[0],{...previous[0],description:"older"}],[current[0]]],[previous,[current[0],{...current[0],description:"second"}]]]){
 assert.deepEqual(optimized(a,b),baseline(a,b));
}
const messages=[{role:"system",content:"initial",timestamp:0,toolsAdded:previous,sections:{a:"old"}},{role:"user",content:"hello",timestamp:1},{role:"system",content:"updated",timestamp:2,toolsRemoved:[{name:"tool_0"}],toolsAdded:[changed.at(-1)],sections:{a:null,b:"new"}}];
assert.deepEqual(getCurrentSystemMessage(messages),oldSystem(messages));
function trial(fn){const started=performance.now();for(let i=0;i<400;i++){const r=fn(previous,i%20===0?changed:current);assert.equal(r.toolsAdded.length,i%20===0?3:0);assert.equal(r.toolsRemoved.length,i%20===0?3:0);}return performance.now()-started;}
const a=[],b=[];
for(const f of [baseline,optimized])trial(f);
for(const f of [baseline,optimized,optimized,baseline,baseline,optimized,optimized,baseline]){global.gc();(f===baseline?a:b).push(trial(f));}
const median=x=>{x.sort((a,b)=>a-b);return (x[1]+x[2])/2;};
console.log(JSON.stringify({rounds:400,tools:80,baselineMs:median(a),optimizedMs:median(b),speedup:median(a)/median(b),baselineSamples:a,optimizedSamples:b},null,2));
