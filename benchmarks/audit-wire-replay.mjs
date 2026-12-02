import assert from "node:assert/strict";
import {serialize} from "node:v8";
import {performance} from "node:perf_hooks";
import {AuditWireEncoder,AuditWireDecoder} from "../packages/core/dist/harness/audit-wire.js";
import {auditSnapshotUnits} from "../packages/core/dist/harness/episode-writer.js";
const source="证据：完整正文与记录。😀\ud800".repeat(1500);
const history=[{role:"system",content:"系统提示词".repeat(512),timestamp:0},{role:"user",content:"read evidence",timestamp:1}];
const contexts=[];
for(let i=0;i<48;i++){
  history.push({role:"assistant",content:[{type:"toolCall",name:"read",id:"call-"+i,arguments:{path:"evidence.txt"}}],timestamp:i+2});
  history.push({role:"toolResult",toolName:"read",toolCallId:"call-"+i,content:[{type:"text",text:JSON.stringify({excerpt:source,sequence:i})}],details:{displayText:source,source:"evidence.txt"},timestamp:i+2});
  contexts.push({trace:{modelCallId:"model-"+i},model:"fixture",context:{messages:[...history]},maxTokens:1024});
}
const encoder=new AuditWireEncoder(),decoder=new AuditWireDecoder();
let baseBytes=0,deltaBytes=0;
for(const payload of contexts){
  assert.notEqual(auditSnapshotUnits(payload),undefined);
  const original=serialize(payload),snapshot=encoder.snapshot(payload);
  assert.ok(snapshot);
  const incoming=new Map();
  const wire=decoder.open(snapshot.buffer,incoming);
  assert.equal(JSON.stringify(wire,(_,value)=>typeof value==="string"?decoder.resolve(value,incoming):value),JSON.stringify(payload));
  baseBytes+=original.byteLength;deltaBytes+=snapshot.buffer.byteLength;
  decoder.acknowledge(incoming);encoder.settle(snapshot.candidates,true);
}
function run(delta){
  const begin=performance.now();let bytes=0;
  for(let iteration=0;iteration<10;iteration++){
    const encoder=new AuditWireEncoder();
    for(const payload of contexts){
      if(delta){
        const snapshot=encoder.snapshot(payload);assert.ok(snapshot);
        bytes+=snapshot.buffer.byteLength;encoder.settle(snapshot.candidates,true);
      }else{
        assert.notEqual(auditSnapshotUnits(payload),undefined);
        bytes+=serialize(payload).byteLength;
      }
    }
  }
  return {elapsedMs:performance.now()-begin,bytes};
}
const a=[],b=[];
for(const delta of [false,true,true,false]){global.gc?.();(delta?b:a).push(run(delta));}
console.log(JSON.stringify({contexts:contexts.length,baseBytes,deltaBytes,reduction:1-deltaBytes/baseBytes,baseSamples:a,deltaSamples:b},null,2));
