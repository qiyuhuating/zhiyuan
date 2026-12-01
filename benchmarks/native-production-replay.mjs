import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {createRequire} from "node:module";
import {measureSourceText,measureSourceTextJS} from "../packages/core/dist/utils/source-text.js";
const addon=createRequire(import.meta.url)("../packages/core/native/text-scan-"+process.platform+"-"+process.arch+"-unicode"+process.versions.unicode+".node");
const valid=Buffer.from(Array.from({length:0x110000},(_,i)=>i<0xd800||i>0xdfff?String.fromCodePoint(i):"").join(""));
assert.equal(addon.scanOptimized(valid).hanCharacters,(valid.toString("utf8").match(/\p{Script=Han}/gu)??[]).length);
for(const [name,source] of [
  ["mixed",("A compass lay on the table. "+String.fromCodePoint(0x6797,0x6708)+" Don't forget the evidence.\n").repeat(30000)],
  ["ascii", "A letter reached the archive. Don't forget it.\n".repeat(50000)],
  ["unicode", (String.fromCodePoint(0x6797,0x6708,0x20000,0x1f409)+" \r\n").repeat(80000)],
]) {
  assert.deepEqual(measureSourceText(source),measureSourceTextJS(source));
  const times=[[],[]];
  for(let i=0;i<20;i++)for(const j of [i%2,(i+1)%2]) {
    const t=performance.now();const result=(j?measureSourceText:measureSourceTextJS)(source);assert.ok(result.lineCount);times[j].push(performance.now()-t);
  }
  const p95=a=>+a.sort((x,y)=>x-y)[18].toFixed(3);
  console.log(JSON.stringify({name,bytes:Buffer.byteLength(source),jsP95:p95(times[0]),nativeP95:p95(times[1])}));
}
