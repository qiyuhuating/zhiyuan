import { parentPort } from "node:worker_threads";


import { resolve } from "node:path";
import type { StorySearchMessage, StorySearchControl } from "./story-search.js";

const { LocalSearchIndex } = await import(new URL(import.meta.url.endsWith(".ts") ? "./local-search.ts" : "./local-search.js", import.meta.url).href) as typeof import("./local-search.js");
type Index=InstanceType<typeof LocalSearchIndex>;
const port=parentPort!;
const indexes=new Map<string,Index>();
let idle:ReturnType<typeof setTimeout>|undefined;
function closeIndexes(){
  for(const index of indexes.values())index.close();
  indexes.clear();
}
function getIndex(path:string):Index{
  if(path===":memory:")return new LocalSearchIndex(path);
  const key=resolve(path);
  const existing=indexes.get(key);
  if(existing){indexes.delete(key);indexes.set(key,existing);return existing;}
  if(indexes.size>=2){
    const oldest=indexes.keys().next().value!;
    indexes.get(oldest)!.close();indexes.delete(oldest);
  }
  const index=new LocalSearchIndex(key,{cacheKiB:512});
  indexes.set(key,index);
  return index;
}
port.on("message",(request:StorySearchMessage|StorySearchControl)=>{
  clearTimeout(idle);
  if("releasePath" in request){
    const key=resolve(request.releasePath);
    try{indexes.get(key)?.close();indexes.delete(key);port.postMessage({id:request.id,released:true});}
    catch(error){port.postMessage({id:request.id,error:String(error)});}
    finally{idle=setTimeout(closeIndexes,1000);idle.unref();}
    return;
  }
  let index:Index|undefined;
  try{
    index=getIndex(request.path);

    if(request.baseRevision!==undefined){
      if(!index.applyDocumentDelta(request.scope,request.baseRevision,request.revision,request.documents,request.removed??[])){
        port.postMessage({id:request.id,needsFull:true});
        return;
      }
    }else{
      index.refreshScope(request.scope,request.revision,()=>request.documents);
    }
    const ranks=index.searchRanksAtRevision(request.query,{scope:request.scope,limit:200},request.revision);
    if(!ranks){port.postMessage({id:request.id,needsFull:true});return;}
    port.postMessage({id:request.id,ranks});
  }catch(error){
    if(index&&request.path!==":memory:"){
      indexes.delete(resolve(request.path));
      index.close();
    }
    port.postMessage({id:request.id,error:error instanceof Error?error.message:String(error),code:(error as NodeJS.ErrnoException).code});
  }finally{
    if(request.path===":memory:")index?.close();
    idle=setTimeout(closeIndexes,1000);
    idle.unref();
  }
});
