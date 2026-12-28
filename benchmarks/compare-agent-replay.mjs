import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

const args=process.argv.slice(2);
const divider=args.indexOf("--");
assert.ok(divider>0&&divider<args.length-1,"Pass baseline-json... -- candidate-json...");
const metrics=["final32ToolRoundTripP95Ms","loopP99Ms","elapsedMs","peakRssMiB","auditPayloadBytes","sqlitePageBytes","auditReadAllMs","auditPagedReadMs"];
const parity=["payloadDigest","requests","summaryCalls","summaryBytes","requestBytes","auditEvents"];
const median=values=>{
  const sorted=values.slice().sort((a,b)=>a-b),mid=sorted.length>>1;
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
};
async function group(paths){
  const groups=new Map();
  for(const path of paths){
    const rows=JSON.parse(await readFile(path,"utf8"));
    assert.ok(Array.isArray(rows)&&rows.length>0,"No samples in "+path);
    for(const row of rows){
      assert.ok(Number.isSafeInteger(row.liveMessages)&&row.liveMessages>0,"Missing tool-call count");
      assert.ok(row.scope==="window"||row.scope==="full","Invalid history scope");
      assert.match(row.payloadDigest,/^[a-f0-9]{64}$/);
      for(const key of parity.slice(1))assert.ok(Number.isSafeInteger(row[key])&&row[key]>=0,"Missing "+key+" in "+path);
      if(row.wireDigests!==undefined){
        assert.equal(row.wireDigests.length,row.requests);
        for(const digest of row.wireDigests)assert.match(digest,/^[a-f0-9]{64}$/);
      }
      const key=row.liveMessages+"/"+row.scope;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(row);
    }
  }
  return groups;
}
const [before,after]=await Promise.all([group(args.slice(0,divider)),group(args.slice(divider+1))]);
assert.deepEqual([...before.keys()].sort(),[...after.keys()].sort(),"Workloads differ");
const output=[];
for(const [workload,base] of before){
  const candidate=after.get(workload);
  assert.equal(base.length,candidate.length,workload+" replica count differs");
  const both=[...base,...candidate];
  for(const key of parity)for(const s of both)assert.equal(s[key],base[0][key],workload+" changed "+key);
  const withDigests=both.some(row=>row.wireDigests!==undefined);
  if(withDigests)
    for(const row of both)assert.deepEqual(row.wireDigests,base[0].wireDigests,workload+" changed model request bytes");
  const comparisons={};
  for(const key of metrics){
    if(!both.some(s=>s[key]!==undefined))continue;
    assert.ok(both.every(s=>Number.isFinite(s[key])&&s[key]>=0),workload+" missing "+key);
    const a=median(base.map(s=>s[key])),b=median(candidate.map(s=>s[key]));
    comparisons[key]={baseline:a,candidate:b,percentChange:a===0?null:100*(b/a-1)};
  }
  output.push({workload,processesPerArm:base.length,wireDigestsChecked:withDigests,comparisons});
}
console.log(JSON.stringify(output,null,2));
