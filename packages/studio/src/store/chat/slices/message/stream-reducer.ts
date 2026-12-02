import type { MessagePart } from "../../types";

export const MAX_TOOL_LOGS=80;
export type StreamTextDelta={kind:"thinking"|"text";text:string};

/** One immutable part update per contiguous run, not per SSE fragment. */
export function applyStreamTextDeltas(parts:ReadonlyArray<MessagePart>,deltas:ReadonlyArray<StreamTextDelta>):MessagePart[]{
  const next=[...parts];
  let kind:StreamTextDelta["kind"]|undefined;
  let chunks:string[]=[];
  const flush=()=>{
    if(!kind||!chunks.length)return;
    const last=next[next.length-1];
    const content=chunks.join("");
    if(kind==="thinking"){
      if(last?.type==="thinking")next[next.length-1]={...last,content:last.content+content};
    }else if(last?.type==="text")next[next.length-1]={...last,content:last.content+content};
    else next.push({type:"text",content});
    chunks=[];
  };
  for(const delta of deltas){
    if(!delta.text)continue;
    if(delta.kind!==kind){flush();kind=delta.kind;}
    chunks.push(delta.text);
  }
  flush();
  return next;
}

/** Copy only the bounded suffix, even for oversized incoming batches. */
export function appendBoundedToolLogs(existing:ReadonlyArray<string>|undefined,incoming:ReadonlyArray<string>):string[]{
  if(incoming.length>=MAX_TOOL_LOGS)return incoming.slice(-MAX_TOOL_LOGS);
  const remaining=MAX_TOOL_LOGS-incoming.length;
  return [...(existing?.slice(-remaining)??[]),...incoming];
}
