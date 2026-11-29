import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {tokenizeSearchText,tokenizeSearchTextForIndex} from "../packages/core/dist/retrieval/local-search.js";
const addon=createRequire(import.meta.url)("../packages/core/native/text-scan-"+process.platform+"-"+process.arch+"-unicode"+process.versions.unicode+".node");
const corpus=JSON.parse(await readFile(new URL("./model-replay-corpus.json",import.meta.url),"utf8"));
let accepted=0;
function verify(source){
 const normalized=source.normalize("NFKC").toLocaleLowerCase();
 const packed=addon.tokenizeAscii(Buffer.from(normalized));
 const expected=tokenizeSearchText(source).join(" ");
 if(packed!==null){assert.equal(packed,expected,JSON.stringify(source.slice(0,300)));accepted++;}
 assert.equal(tokenizeSearchTextForIndex(source),expected);
}
const alphabet="abcdefghijklmnopqrstuvwxyz0123456789 \t\r\n.,!?;:()-_"+String.fromCharCode(34,39);
let seed=0x5ea14321;
function rand(){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0;}
for(let i=0;i<5000;i++)verify(Array.from({length:rand()%400},()=>alphabet[rand()%alphabet.length]).join(""));
for(const a of ["a","ab","1","12"," ",""])for(const b of alphabet)for(const c of ["a","ab","1","12"," ",""])verify(a+b+c);
for(const row of corpus)verify(row.content);
for(const [name,source] of [["english-prose",(corpus.map(c=>c.content).join("\n")+"\n").repeat(100)],["mixed-script",("Mara returned the key. "+String.fromCodePoint(0x6797,0x6708,0x20000)+"\n").repeat(2000)],["ascii-summary","mara returned the brass key to ivo after the second bell. ".repeat(10000)]]){
 verify(source);
 const times=[[],[]];for(let i=0;i<10;i++)for(const j of [i%2,1-i%2]){
  const t=performance.now();const result=j?tokenizeSearchTextForIndex(source):tokenizeSearchText(source).join(" ");assert.ok(result.length);times[j].push(performance.now()-t);
 }
 const p95=a=>+a.sort((x,y)=>x-y).at(-1).toFixed(3);
 console.log(JSON.stringify({name,bytes:Buffer.byteLength(source),nativeAccepted:addon.tokenizeAscii(Buffer.from(source.normalize("NFKC").toLocaleLowerCase()))!==null,jsP95:p95(times[0]),optimizedP95:p95(times[1])}));
}
console.log(JSON.stringify({differentialNativeAccepted:accepted}));
