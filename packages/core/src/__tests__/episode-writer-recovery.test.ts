import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {expect,it,vi} from "vitest";
import {EpisodeWriter} from "../harness/episode-writer.js";
import {EPISODE_INSERT_SQL} from "../harness/episode-schema.js";
import {CreativeEpisodeStore} from "../harness/episode-store.js";
import type {CreativeEpisodeEvent} from "../harness/contracts.js";

it.each(["before-transaction","after-commit","withhold-reply"] as const)(
  "keeps the writer usable after the Worker fault %s without replaying uncertain writes",async(fault)=>{
    const root=await mkdtemp(join(tmpdir(),"episode-worker-loss-"));
    const path=join(root,"episodes.db"),store=new CreativeEpisodeStore(path);
    let starts=0;
    const writer=new EpisodeWriter(path,EPISODE_INSERT_SQL,(url,options)=>++starts===1
      ? new Worker(new URL("./helpers/episode-worker-fault.ts",import.meta.url),{...options,workerData:{...options.workerData,fault}})
      : new Worker(url,options),1_000);
    const text="不可重复写入的证据".repeat(900);
    const event=(marker:string):CreativeEpisodeEvent=>({
      version:2,seq:0,episodeId:"episode",workId:null,type:"model-call-started",
      timestamp:"2026-01-01T00:00:00.000Z",payload:{marker,text},
    });
    const rows=()=>store.listEvents("episode","model-call-started").map(e=>e.payload);
    try{
      store.start({version:2,id:"episode",workId:null,profileId:"workspace-default",status:"running",startedAt:new Date().toISOString(),completedAt:null},{});
      const first=writer.append([event("active")]).catch((e:unknown)=>e);
      await Promise.resolve(); // FIFO pump posts the first batch before the second admission.
      const second=writer.append([event("queued")]).catch((e:unknown)=>e);
      const [active,queued]=await Promise.all([first,second]);
      expect(rows()).toEqual(fault!=="before-transaction"?[{marker:"active",text}]:[]);
      expect(active).toMatchObject({code:"EPISODE_WRITE_OUTCOME_UNKNOWN"});
      if(fault==="withhold-reply")expect(active).toMatchObject({cause:{message:expect.stringContaining("within 1000 ms")}});
      expect(queued).toMatchObject({code:"EPISODE_WRITE_NOT_DISPATCHED"});
      await writer.append([event("fresh")]);
      expect(starts).toBe(2);
      expect(rows()).toEqual([
        ...(fault!=="before-transaction"?[{marker:"active",text}]:[]),
        {marker:"fresh",text},
      ]);
    }finally{
      await writer.closeAsync();
      store.close();
      await rm(root,{recursive:true,force:true});
    }
  },
);

it("reconciles exact committed lifecycle receipts and does not invent an absent receipt",async()=>{
  const root=await mkdtemp(join(tmpdir(),"episode-receipt-proof-"));
  const path=join(root,"episodes.db"),store=CreativeEpisodeStore.forAsyncWrites(path);
  const lifecycle=EpisodeWriter.prototype.lifecycle;
  const unknown=()=>Object.assign(new Error("fixture dropped the reply"),{code:"EPISODE_WRITE_OUTCOME_UNKNOWN"});
  const fault=vi.spyOn(EpisodeWriter.prototype,"lifecycle").mockImplementation(async function(this:EpisodeWriter,event,change){
    if(event.payload.actionExecutionId==="not-written")throw unknown();
    if(event.payload.actionExecutionId==="wrong-bytes"){
      await lifecycle.call(this,{...event,payload:{...event.payload,result:"different bytes"}},change);
      throw unknown();
    }
    await lifecycle.call(this,event,change);
    throw unknown();
  });
  try{
    const initial={version:2 as const,id:"episode",workId:null,profileId:"workspace-default",status:"running" as const,
      startedAt:"2026-01-01T00:00:00.000Z",completedAt:null};
    await expect(store.startAsync(initial,{mode:"chat"})).resolves.toEqual(initial);
    const action={episodeId:"episode",workId:null,type:"action-completed",capabilityId:"workspace",actionId:"write",
      payload:{actionExecutionId:"action-proof",result:"Exact 内容\u0000😀"}};
    await expect(store.appendActionAsync(action,"work")).resolves.toMatchObject({workId:"work"});
    for(const actionExecutionId of ["not-written","wrong-bytes"]){
      await expect(store.appendActionAsync({...action,payload:{...action.payload,actionExecutionId}}))
        .rejects.toMatchObject({code:"EPISODE_WRITE_OUTCOME_UNKNOWN"});
    }
    await expect(store.finishWithEventAsync(initial.id,"completed","2026-01-01T00:00:01.000Z"))
      .resolves.toMatchObject({workId:"work",status:"completed"});
    expect(fault).toHaveBeenCalledTimes(5); // No lifecycle call was replayed to prove success.
    await store.closeAsync();
    const reader=new CreativeEpisodeStore(path);
    try{
      expect(reader.listEvents(initial.id).map(e=>e.type)).toEqual([
        "episode-started","episode-work-bound","action-completed","action-completed","episode-completed",
      ]);
      expect(reader.listEvents(initial.id,"action-completed").map(e=>e.payload)).toEqual([
        action.payload,{actionExecutionId:"wrong-bytes",result:"different bytes"},
      ]);
    }finally{reader.close();}
  }finally{
    fault.mockRestore();
    await store.closeAsync();
    await rm(root,{recursive:true,force:true});
  }
});
