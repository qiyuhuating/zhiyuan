import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect,it } from "vitest";
import { CreativeEpisodeStore } from "../harness/episode-store.js";
import { AuditMessageProjection } from "../harness/audit-message-projection.js";

it("acknowledges only committed writes, rolls back failed batches and bounds queued work",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-writer-"));
  const path=join(root,"episodes.db");
  const store=new CreativeEpisodeStore(path);
  const observer=new DatabaseSync(path);
  const event={episodeId:"episode",workId:null,type:"action-evidence",payload:{marker:1}};
  try{
    store.start({version:2,id:"episode",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
    await store.appendAsync(event);
    observer.exec("BEGIN IMMEDIATE");
    let acknowledged=false;
    const pending=store.appendAsync(event).then(()=>{acknowledged=true;});
    try{
      await delay(30);
      expect(acknowledged).toBe(false);
      expect(()=>store.close()).toThrow(/Await episode persistence/);
    }finally{observer.exec("ROLLBACK");}
    await pending;
    expect(store.listEvents("episode")).toHaveLength(3);
    observer.exec("CREATE TRIGGER reject_event BEFORE INSERT ON creative_episode_events WHEN NEW.type='fixture-rejected' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
    await expect(store.appendBatchAsync([event,{...event,type:"fixture-rejected"}])).rejects.toThrow(/fixture rollback/);
    expect(store.listEvents("episode")).toHaveLength(3);
    observer.exec("DROP TRIGGER reject_event");
    const writes=Array.from({length:256},(_,i)=>store.appendAsync({...event,payload:{i}}));
    const overflow=store.appendAsync(event);
    await expect(overflow).rejects.toMatchObject({code:"EPISODE_WRITE_BACKPRESSURE"});
    await Promise.all(writes);
    const rows=store.listEvents("episode");
    expect(rows).toHaveLength(259);
    expect(rows.map(row=>row.seq)).toEqual(Array.from({length:259},(_,i)=>i));
    expect(rows.slice(3).map(row=>row.payload.i)).toEqual(Array.from({length:256},(_,i)=>i));
    expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_events").get()?.n).toBe(259);
  }finally{observer.close();store.close();await rm(root,{recursive:true,force:true});}
});

it("shares a database writer across stores and releases only the closing lease",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-shared-writer-"));
  const path=join(root,"episodes.db");
  const first=new CreativeEpisodeStore(path),second=new CreativeEpisodeStore(path);
  const event={episodeId:"episode",workId:null,type:"action-evidence",payload:{marker:1}};
  let firstClosed=false;
  try{
    first.start({version:2,id:"episode",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
    first.prepareWrites();
    await first.appendAsync(event);
    const pending=second.appendAsync({...event,payload:{marker:2}});
    first.close();firstClosed=true;
    await pending;
    await second.appendAsync({...event,payload:{marker:3}});
    expect(second.listEvents("episode").slice(1).map(row=>row.payload.marker)).toEqual([1,2,3]);
  }finally{if(!firstClosed)first.close();await second.closeAsync();await rm(root,{recursive:true,force:true});}
});

it("commits asynchronous lifecycle and reconstructs deduplicated immutable audit snapshots",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-audit-fragments-"));
  const path=join(root,"episodes.db");
  const store=CreativeEpisodeStore.forAsyncWrites(path);
  const text="中😀\ud800".repeat(3000);
  const literal="\u0000zhiyuan:audit:r"+"0".repeat(64);
  try{
    const episode={version:2 as const,id:"episode",workId:null,profileId:"workspace-default",status:"running" as const,startedAt:new Date().toISOString(),completedAt:null};
    await store.startAsync(episode,{});
    await store.bindWorkAsync("episode","book");
    await store.bindWorkAsync("episode","book");
    const payload={text,literal,revision:1};
    const write=store.appendAsync({episodeId:"episode",workId:"book",type:"model-call-started",payload});
    payload.revision=2;
    await write;
    await store.appendAsync({episodeId:"episode",workId:"book",type:"model-call-completed",payload});
    await store.appendAsync({episodeId:"episode",workId:"book",type:"fixture-custom",payload:{value:{toJSON(){return "custom";}}}});
    const terminal=await store.finishWithEventAsync("episode","completed");
    expect(terminal.status).toBe("completed");
    const events=store.listEvents("episode");
    expect(events.map(e=>e.type)).toEqual(["episode-started","episode-work-bound","model-call-started","model-call-completed","fixture-custom","episode-completed"]);
    expect(events[2]!.payload).toEqual({text,literal,revision:1});
    expect(events[3]!.payload).toEqual({text,literal,revision:2});
    expect(events[4]!.payload).toEqual({value:"custom"});
    const observer=new DatabaseSync(path);
    try{
      expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_audit_fragments").get()?.n).toBe(1);
      expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_audit_refs").get()?.n).toBe(2);
      expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_audit_encoding").get()?.n).toBe(2);
    }finally{observer.close();}
  }finally{await store.closeAsync();await rm(root,{recursive:true,force:true});}
});

it("reuses acknowledged wire strings without trusting message identity and rolls back action binding",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-incremental-wire-"));
  const path=join(root,"episodes.db");
  const store=CreativeEpisodeStore.forAsyncWrites(path);
  const content="独立的审计正文😀\ud800".repeat(1500);
  const literal="\u0000zhiyuan:wire:r1";
  try{
    await store.startAsync({version:2,id:"episode",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
    const observer=new DatabaseSync(path);
    try{
      observer.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON creative_episode_events WHEN NEW.type='model-call-started' BEGIN SELECT RAISE(ABORT,'fixture wire rollback'); END;");
      const event={episodeId:"episode",workId:null,type:"model-call-started",payload:{context:{messages:[{role:"user",content,literal}]}}};
      await expect(store.appendAsync(event)).rejects.toThrow(/fixture wire rollback/);
      observer.exec("DROP TRIGGER reject_audit");
      await store.appendAsync(event);
      const pending=store.appendAsync(event);
      event.payload.context.messages[0]!.content="modified";
      await pending;
      await store.appendAsync(event);
      const receipts=store.listEvents("episode","model-call-started");
      expect(receipts.map(x=>(x.payload.context as typeof event.payload.context).messages[0])).toEqual([
        {role:"user",content,literal},{role:"user",content,literal},{role:"user",content:"modified",literal}
      ]);
      observer.exec("CREATE TRIGGER reject_action BEFORE INSERT ON creative_episode_events WHEN NEW.type='action-completed' BEGIN SELECT RAISE(ABORT,'fixture action rollback'); END;");
      const action={episodeId:"episode",workId:null,type:"action-completed",payload:{ok:true}};
      await expect(store.appendActionAsync(action,"work-a")).rejects.toThrow(/fixture action rollback/);
      expect(store.requireEpisode("episode").workId).toBeNull();
      expect(store.listEvents("episode","episode-work-bound")).toHaveLength(0);
      observer.exec("DROP TRIGGER reject_action");
      expect((await store.appendActionAsync(action,"work-a")).workId).toBe("work-a");
      expect((await store.appendActionAsync(action,"work-b")).workId).toBe("work-a");
      expect(store.listEvents("episode").slice(-3).map(e=>[e.type,e.workId])).toEqual([
        ["episode-work-bound","work-a"],["action-completed","work-a"],["action-completed","work-a"]
      ]);
      const synced={episodeId:"episode",workId:"work-b",type:"work-artifacts-synced",payload:{workId:"work-b"}};
      expect((await store.appendActionAsync(synced,"work-b",true)).workId).toBe("work-a");
      expect(store.listEvents("episode","work-artifacts-synced").map(e=>e.workId)).toEqual(["work-b"]);
    }finally{observer.close();}
  }finally{await store.closeAsync();await rm(root,{recursive:true,force:true});}
});

it("commits complete message references with exact JSON and invalidates retired projections",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-message-reference-"));
  const path=join(root,"episodes.db");
  const store=CreativeEpisodeStore.forAsyncWrites(path);
  const projection=new AuditMessageProjection();
  const source={role:"toolResult",toolName:"read",toolCallId:"call-1",content:[{type:"text",text:"历史😀\ud800".repeat(400)}],details:{literal:"\u0000zhiyuan:audit:m"+"0".repeat(64),wire:"\u0000zhiyuan:wire:m1"},timestamp:1};
  try{
    await store.startAsync({version:2,id:"episode",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
    const first=projection.project(source);
    expect(projection.project(source)).toBe(first);
    expect(Object.isFrozen(first.content[0])).toBe(true);
    expect(Object.isFrozen(source.content[0])).toBe(false);
    const expected=JSON.parse(JSON.stringify(first));
    const event={episodeId:"episode",workId:null,type:"model-call-started",payload:{context:{messages:[first]}}};
    const observer=new DatabaseSync(path);
    try{
      observer.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON creative_episode_events WHEN NEW.type='model-call-started' BEGIN SELECT RAISE(ABORT,'message rollback'); END;");
      await expect(store.appendAsync(event)).rejects.toThrow(/message rollback/);
      observer.exec("DROP TRIGGER reject_audit");
      await store.appendAsync(event);
      await store.appendAsync(event);
      expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_audit_fragments").get()?.n).toBe(1);
      expect(observer.prepare("SELECT count(*) AS n FROM creative_episode_audit_refs").get()?.n).toBe(2);
      source.content=[{type:"text",text:"archived"}];
      projection.invalidate(source);
      const next=projection.project(source);
      expect(next).not.toBe(first);
      await store.appendAsync({...event,payload:{context:{messages:[next]}}});
      expect(store.listEvents("episode","model-call-started").map(e=>(e.payload.context as {messages:unknown[]}).messages[0])).toEqual([expected,expected,next]);
      const short=projection.project({role:"user",content:"x".repeat(300)+"\\u0000zhiyuan:wire:m1",timestamp:2});
      const shortEvent={...event,payload:{context:{messages:[short]}}};
      await store.appendAsync(shortEvent);
      await store.appendAsync(shortEvent);
      expect(store.listEvents("episode","model-call-started").slice(-2).map(e=>e.payload)).toEqual([shortEvent.payload,shortEvent.payload]);
    }finally{observer.close();}
  }finally{await store.closeAsync();await rm(root,{recursive:true,force:true});}
});

it("adopts exclusively owned graphs without copying or partially freezing unsupported input",()=>{
  const projection=new AuditMessageProjection();
  const owned={role:"system",content:"owned",toolsAdded:[{name:"read",parameters:{type:"object"}}]};
  expect(projection.adopt(owned)).toBe(owned);
  expect(Object.isFrozen(owned.toolsAdded[0]!.parameters)).toBe(true);
  expect(projection.project(owned)).toBe(owned);
  const external={role:"user",content:{text:"mutable"}};
  expect(projection.project(external)).not.toBe(external);
  expect(Object.isFrozen(external.content)).toBe(false);
  const unsupported={child:{x:1},get value(){return 2;}};
  expect(projection.adopt(unsupported)).toBe(unsupported);
  expect(Object.isFrozen(unsupported.child)).toBe(false);
});

it("reclaims projection admission when the live context moves forward",()=>{
  const projection=new AuditMessageProjection();
  const retained={role:"user",content:"retained"};
  const snapshot=projection.project(retained);
  for(let i=0;i<255;i++)projection.project({role:"user",content:String(i)});
  const next={role:"user",content:"next"};
  expect(projection.project(next)).toBe(next);
  projection.retain([retained,next]);
  expect(projection.project(retained)).toBe(snapshot);
  expect(projection.project(next)).not.toBe(next);
});

it("renews the shared audit dictionary after a durable idle episode boundary",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-wire-epoch-"));
  const store=CreativeEpisodeStore.forAsyncWrites(join(root,"episodes.db"));
  const start=(id:string)=>store.startAsync({version:2,id,workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
  const first="first".repeat(2000),second="second".repeat(2000);
  const event=(episodeId:string,text:string)=>({episodeId,workId:null,type:"model-call-started",payload:{context:{messages:[{role:"user",content:text}]}}});
  try{
    await start("first");
    await store.appendAsync(event("first",first));
    await start("second");
    // Other sessions may have admitted references before the terminal write settles.
    await Promise.all([
      store.finishWithEventAsync("first","completed"),
      store.appendAsync(event("second",second)),
    ]);
    await store.appendAsync(event("second",first));
    await store.finishWithEventAsync("second","completed");
    expect(store.listEvents("first","model-call-started").map(x=>x.payload)).toEqual([event("first",first).payload]);
    expect(store.listEvents("second","model-call-started").map(x=>x.payload)).toEqual([event("second",second).payload,event("second",first).payload]);
  }finally{await store.closeAsync();await rm(root,{recursive:true,force:true});}
});
