import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";

type Frame={event:string;data:string;bytes:number};
type EventHandler=(frame:Frame)=>void;
const subscribers=new Set<EventHandler>();

// Counts include the write currently blocked on downstream demand.
// The estimate also covers SSE framing overhead; JSON escapes line breaks.
const MAX_PENDING_EVENTS=128;
const MAX_PENDING_BYTES=512*1024;
const frame=(event:string,data:string):Frame=>({event,data,bytes:Buffer.byteLength(event)+Buffer.byteLength(data)+32});
const ping=frame("ping","");

export function broadcast(event:string,data:unknown):void{
  if(!subscribers.size)return;
  let message:Frame;
  try{message=frame(event,JSON.stringify(data)??"null");}
  catch(error){
    // A transient UI event cannot determine the Agent's durable outcome.
    process.emitWarning("Cannot serialize Studio event "+event+": "+String(error));
    return;
  }
  for(const subscriber of subscribers)subscriber(message);
}

export function registerStudioEvents(app:Hono,loadTask?:(sessionId:string)=>Promise<unknown>,delegateSession?:(request:Request)=>Promise<Response>):void{
  app.get("/api/v1/events",c=>{
    const sessionId=c.req.query("sessionId");
    if(sessionId&&delegateSession)return delegateSession(c.req.raw);
    return streamSSE(c,async stream=>{
      const queue:Frame[]=[];
      let pendingBytes=0,pendingEvents=0;
      let ready=false,draining=false,stopped=false;
      let keepAlive:ReturnType<typeof setInterval>|undefined;
      let finish!:()=>void;
      const closed=new Promise<void>(resolve=>{finish=resolve;});

      function stop():void{
        if(stopped)return;
        stopped=true;
        subscribers.delete(enqueue);
        queue.length=0;
        pendingBytes=0;pendingEvents=0;
        if(keepAlive)clearInterval(keepAlive);
        finish();
        // A slow connection is disposable. The browser can reconnect and
        // rehydrate from the transcript and request snapshots.
        if(!stream.aborted)stream.abort();
      }
      function admit(message:Frame):boolean{
        if(stopped)return false;
        if(pendingEvents>=MAX_PENDING_EVENTS||pendingBytes+message.bytes>MAX_PENDING_BYTES){
          stop();
          return false;
        }
        pendingEvents++;pendingBytes+=message.bytes;
        return true;
      }
      async function send(message:Frame):Promise<void>{
        await stream.writeSSE({event:message.event,data:message.data});
        if(!stopped){pendingEvents--;pendingBytes-=message.bytes;}
      }
      async function drain():Promise<void>{
        if(!ready||draining||stopped)return;
        draining=true;
        try{
          while(!stopped&&queue.length)await send(queue.shift()!);
        }catch(error){
          process.emitWarning("Cannot deliver Studio event: "+String(error));
          stop();
        }finally{draining=false;}
      }
      function enqueue(message:Frame):void{
        if(!admit(message))return;
        queue.push(message);
        void drain();
      }

      stream.onAbort(stop);
      subscribers.add(enqueue);
      try{
        if(admit(ping))await send(ping);
        if(!stopped&&sessionId&&loadTask){
          const task=await loadTask(sessionId);
          if(!stopped&&task){
            const snapshot=frame("task:snapshot",JSON.stringify(task));
            if(admit(snapshot))await send(snapshot);
          }
        }
        if(!stopped){
          ready=true;
          void drain();
          keepAlive=setInterval(()=>enqueue(ping),30000);
          await closed;
        }
      }finally{stop();}
    });
  });
}
