import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
if(!process.argv[2])throw new Error("Usage: node benchmarks/audit-worker-abba.mjs <baseline core dist>");
const baseline=resolve(process.argv[2]), replay=fileURLToPath(new URL("./active-tool-loop-replay.mjs",import.meta.url));
const samples={base:[],worker:[]};
for(const variant of ["base","worker","worker","base"]){
  const env={...process.env};
  if(variant==="base")env.ZHIYUAN_BENCH_CORE_DIST=baseline;
  else if(process.env.ZHIYUAN_BENCH_CANDIDATE_DIST)env.ZHIYUAN_BENCH_CORE_DIST=resolve(process.env.ZHIYUAN_BENCH_CANDIDATE_DIST);
  else delete env.ZHIYUAN_BENCH_CORE_DIST;
  const result=spawnSync(process.execPath,["--expose-gc",replay],{encoding:"utf8",env});
  assert.equal(result.status,0,result.stderr+"\n"+result.stdout);
  const rows=JSON.parse(result.stdout);
  samples[variant].push(...rows);
  console.log("completed "+variant);
}
const all=[...samples.base,...samples.worker];
assert.equal(new Set(all.map(x=>x.payloadDigest)).size,1);
assert.ok(all.every(x=>x.requests===49&&x.summaryCalls===0));
function median(rows,key){
  const values=rows.map(x=>x[key]).sort((a,b)=>a-b);
  return (values[1]+values[2])/2;
}
const metrics=["elapsedMs","loopP99Ms","loopMaxMs","peakRssMiB","liveHeapMiB","requestBytes","auditPayloadBytes","auditLogicalBytes","auditEvents","auditFragments","naturalHeapMiB","initialHeapMiB","gcCount","naturalGcMs","gcMaxMs","stallMaxMs","stallCount","gcOverlappingStalls"];
if(process.env.ZHIYUAN_AUDIT_WIRE_METRICS==="1")metrics.push("auditTransportBytes","auditTransportSnapshots");
for(const scope of ["full","window"]){
  const result={scope};
  for(const [variant,rows] of Object.entries(samples)){
    const scoped=rows.filter(x=>x.scope===scope);
    result[variant]={...Object.fromEntries(metrics.map(key=>[key,median(scoped,key)])),elapsedSamples:scoped.map(x=>x.elapsedMs),p99Samples:scoped.map(x=>x.loopP99Ms)};
    if(process.env.ZHIYUAN_AUDIT_TIMING==="1")result[variant].auditTimings=scoped.map(x=>x.auditTimings);
  }
  assert.equal(result.base.requestBytes,result.worker.requestBytes);
  console.log(JSON.stringify(result));
}
