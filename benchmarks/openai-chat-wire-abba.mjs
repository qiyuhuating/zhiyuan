import { performance } from "node:perf_hooks";
import { strict as assert } from "node:assert";
import { AuditMessageProjection } from "../packages/core/dist/harness/audit-message-projection.js";
import { toOpenAIChatMessages, encodeOpenAIChatRequest } from "../packages/core/dist/agent/openai-chat-wire.js";
const projections=new AuditMessageProjection();
const messages=[];
for(let i=0;i<48;i++){
  const content=("第"+i+"章，人物与线索\\\"\n\ud800").repeat(350);
  messages.push(projections.adopt({role:"user",content,timestamp:i}));
}
const contexts=messages.map((_,i)=>({systemPrompt:"创作",messages:messages.slice(0,i+1)}));
const payload={model:"test",messages:[],stream:false,temperature:0.7};
const baseline=c=>JSON.stringify({...payload,messages:toOpenAIChatMessages(c)});
const candidate=c=>encodeOpenAIChatRequest(payload,c);
for(const c of contexts)assert.equal(candidate(c),baseline(c));
const mutable={systemPrompt:"test",messages:[{role:"user",content:"old",timestamp:0}]};
assert.equal(candidate(mutable),baseline(mutable));mutable.messages[0].content="new";assert.equal(candidate(mutable),baseline(mutable));
function run(fn){global.gc?.();const start=performance.now();let bytes=0;for(let i=0;i<16;i++)for(const c of contexts)bytes+=Buffer.byteLength(fn(c));return {ms:performance.now()-start,bytes};}
const a=[],b=[];
for(let i=0;i<3;i++){a.push(run(baseline));b.push(run(candidate),run(candidate));a.push(run(baseline));}
const median=xs=>xs.map(x=>x.ms).sort((a,b)=>a-b).slice(2,4).reduce((a,b)=>a+b,0)/2;
assert.equal(a[0].bytes,b[0].bytes);
console.log(JSON.stringify({baselineMs:median(a),candidateMs:median(b),bytesPerSample:a[0].bytes,baseline:a,candidate:b}));
