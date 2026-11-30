import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";

type EventHandler = (event: string, data: unknown) => void;
const subscribers = new Set<EventHandler>();
export function broadcast(event: string, data: unknown): void {
  for (const handler of subscribers) {
    handler(event, data);
  }
}


export function registerStudioEvents(app: Hono, loadTask?: (sessionId:string) => Promise<unknown>, delegateSession?: (request:Request)=>Promise<Response>):void {
  app.get("/api/v1/events", c => {
    const sessionId = c.req.query("sessionId");
    if (sessionId && delegateSession) return delegateSession(c.req.raw);
    return streamSSE(c, async stream => {
      const handler: EventHandler = (event,data) => { void stream.writeSSE({event,data:JSON.stringify(data)}); };
      let keepAlive: ReturnType<typeof setInterval>|undefined;
      let finish!:()=>void;
      const closed=new Promise<void>(resolve=>{finish=resolve;});
      stream.onAbort(finish);
      subscribers.add(handler);
      try {
        await stream.writeSSE({event:"ping",data:""});
        if (sessionId && loadTask) {
          const task=await loadTask(sessionId);
          if (task) await stream.writeSSE({event:"task:snapshot",data:JSON.stringify(task)});
        }
        if (!stream.aborted) keepAlive=setInterval(()=>{void stream.writeSSE({event:"ping",data:""});},30000);
        if (!stream.aborted) await closed;
      } finally {
        subscribers.delete(handler);
        if (keepAlive) clearInterval(keepAlive);
      }
    });
  });
}
