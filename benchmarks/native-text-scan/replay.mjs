import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
const {scan,scanPortable,scanOptimized}=createRequire(import.meta.url)("./scan.node");
const scanners=[jsScan,scan,scanPortable,scanOptimized];
function jsScan(bytes) {
  const offsets=[0],decoder=new StringDecoder("utf8");
  let lineCount=0,hanCharacters=0,nonWhitespaceCharacters=0,englishWords=0,state=0;
  const consume=text=>{
    hanCharacters+=(text.match(/\p{Script=Han}/gu)??[]).length;
    for(const _ of text.replace(/\s/gu,""))nonWhitespaceCharacters++;
    for(const match of text.matchAll(/[A-Za-z0-9]+|'+|[^A-Za-z0-9']+/g)){
      const token=match[0];
      if(/[A-Za-z0-9]/.test(token[0])){if(state===0){englishWords++;state=1;}else if(state===2)state=3;}
      else state=token==="'"&&state===1?2:0;
    }
  };
  for(let position=0;position<bytes.length;position+=65536){
    const part=bytes.subarray(position,position+65536);consume(decoder.write(part));
    for(let i=part.indexOf(10);i!==-1;i=part.indexOf(10,i+1)){lineCount++;if(lineCount%128===0)offsets.push(position+i+1);}
  }
  consume(decoder.end());if(bytes.length&&bytes.at(-1)!==10)lineCount++;
  return {lineCount,hanCharacters,nonWhitespaceCharacters,englishWords,offsets};
}
function verify(bytes) {
  const expected=jsScan(bytes);
  for(const fn of scanners.slice(1)){const actual=fn(bytes);assert.deepEqual({...actual,offsets:[...actual.offsets]},expected); }
  return expected;
}
for(const bytes of [Buffer.alloc(0),Buffer.from("林月𠀀\u3000\u0085\ufeff\r\nDon't a'b'c a''b"),Buffer.from([0xe2,0x82,0xff,10]),Buffer.from("a".repeat(65535)+"'b\n𠀀"),Buffer.from("\n".repeat(256)),Buffer.from("x".repeat(65535)+"林月")])verify(bytes);
let seed=0x5ea14321;
const next=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0;};
const alphabet=["a","Z","1","'"," ","\n","\r","林","𠀀","🐉","\u3000","\ufeff","\u0085","-","_"];
for(let i=0;i<300;i++){
  verify(Buffer.from(Array.from({length:next()%4096},()=>alphabet[next()%alphabet.length]).join("")));
  verify(Buffer.from(Array.from({length:next()%512},()=>next()&255)));
}
console.log(JSON.stringify({differentialFixtures:606,arch:process.arch,unicode:process.versions.unicode}));
const cases=[
 ["mixed-20k",Buffer.from(Array.from({length:20000},(_,i)=>`第${i+1}行：江湖故事，人物关系与伏笔。 Don't forget the evidence.\n`).join(""))],
 ["cjk-heavy",Buffer.from("风吹过城墙，林月看向远方。𠀀\n".repeat(50000))],
 ["ascii-heavy",Buffer.from("A letter reached the archive. Don't forget it.\n".repeat(50000))],
];
for(const [name,bytes] of cases){
  verify(bytes);const results=[[],[],[],[]];
  for(let i=0;i<20;i++)for(const version of [i%4,(i+1)%4,(i+2)%4,(i+3)%4]){
    const start=performance.now();const result=scanners[version](bytes);
    results[version].push(performance.now()-start);assert.ok(result.lineCount);
  }
  const stats=samples=>{samples.sort((a,b)=>a-b);return {p50Ms:(samples[9]+samples[10])/2,p95Ms:samples[18]};};
  console.log(JSON.stringify({name,bytes:bytes.length,js:stats(results[0]),rustNapi:stats(results[1]),rustPortable:stats(results[2]),rustOptimized:stats(results[3]),rssMiB:process.memoryUsage().rss/1048576}));
}
