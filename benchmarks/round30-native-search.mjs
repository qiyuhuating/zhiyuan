import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {createRequire} from 'node:module';
import {searchStoryRanks,closeStorySearchWorker,withStorySearchIndexReleased} from '../packages/core/dist/retrieval/story-search.js';
import {LocalSearchIndex} from '../packages/core/dist/retrieval/local-search.js';
import {nativeSearchAvailable} from '../packages/core/dist/retrieval/native-story-search.js';
const root=await mkdtemp(join(tmpdir(),'zhiyuan-native-search-'));
const path=join(root,'story.db'), scope='story-memory', query='青铜 罗盘 amber compass 山谷';
const words=['青铜罗盘在寒冷的山谷中发光。林舟想起故人留下的书信。','城中的钟声响起，河岸上的灯渐渐熄灭。','amber compass river valley, the hidden letter and old bridge.'];
const docs=Array.from({length:1000},(_,i)=>({id:'summary:'+i,scope,kind:'chapter-summary',source:'story/'+i,title:'第'+i+'章 chapter '+i,body:(words[i%words.length]+' ').repeat(12),metadata:{chapter:i}}));
const input=documents=>({path,scope,query,documents});
const run=documents=>searchStoryRanks(input(documents));
const stats=times=>{const a=[...times].sort((x,y)=>x-y);return {p50:+a[Math.ceil(a.length*.5)-1].toFixed(4),p95:+a[Math.ceil(a.length*.95)-1].toFixed(4),p99:+a[Math.ceil(a.length*.99)-1].toFixed(4),max:+a.at(-1).toFixed(4)}};
function equal(actual,expected){
 assert.equal(actual.length,expected.length);
 for(let i=0;i<actual.length;i++){assert.equal(actual[i].id,expected[i].id);assert.ok(Math.abs(actual[i].score-expected[i].score)<=1e-12,JSON.stringify({actual:actual[i],expected:expected[i]}));}
}
function authority(documents){
 const index=new LocalSearchIndex(path);
 try {index.replaceScope(scope,documents);return index.searchRanks(query,{scope,limit:200})}
 finally{index.close()}
}
async function measure(name,operation,count){
 const delay=monitorEventLoopDelay({resolution:1});delay.enable();await new Promise(r=>setTimeout(r,5));
 const times=[];let peak=process.memoryUsage().rss;let external=process.memoryUsage().external;
 for(let i=0;i<count;i++){const t=performance.now();await operation(i);times.push(performance.now()-t);peak=Math.max(peak,process.memoryUsage().rss);external=Math.max(external,process.memoryUsage().external)}
 delay.disable();
 return {name,count,...stats(times),eventLoopP99:+(delay.percentile(99)/1e6).toFixed(3),rssMiB:+(peak/1048576).toFixed(2),externalMiB:+(external/1048576).toFixed(2)}
}
try{
 assert.equal(nativeSearchAvailable,process.env.ZHIYUAN_NATIVE_SEARCH==='1');
 const start=performance.now(),first=await run(docs),cold=performance.now()-start;
 equal(first,authority(docs));
 equal(await run(docs),first);
 for(let i=0;i<5;i++)await run(docs);
 global.gc?.();
 const unchanged=await measure('unchanged',async()=>equal(await run(docs.map(d=>({...d}))),first),64);
 const updateDocs=i=>{const changed=docs.slice();changed[0]={...docs[0],body:docs[0].body+' 更新 '+i};return changed;};
 let last;
 const update=await measure('single_update',async i=>{last=await run(updateDocs(i));},64);
 equal(last,authority(updateDocs(63)));
 const removed=docs.slice(1);
 equal(await run(removed),authority(removed));
 await withStorySearchIndexReleased(path,async()=>rm(path,{force:true}));
 equal(await run(docs),first);
 await closeStorySearchWorker();
 const resetStart=performance.now();equal(await run(docs),first);const reopen=performance.now()-resetStart;
 await closeStorySearchWorker();
 global.gc?.();
 console.log('ROUND30 '+JSON.stringify({mode:nativeSearchAvailable?'native':'worker',cold,reopen,documents:docs.length,bodyBytes:docs.reduce((n,d)=>n+Buffer.byteLength(d.body),0),unchanged,update,rssAfterCloseMiB:process.memoryUsage().rss/1048576,sqlite:process.versions.sqlite}));
} finally{await closeStorySearchWorker();await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
