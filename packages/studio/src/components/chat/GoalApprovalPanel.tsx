import { useEffect, useState } from "react";
import { fetchJson, postApi } from "../../hooks/use-api";

type Goal = {
  plan: {id:string;goal:string;nodes:{id:string;dependsOn:string[];priority?:number;capabilityId:string;actionId:string;risk:string;parameters:Record<string,unknown>;inputs:{workId:string;artifactId:string;revisionId:string}[];acceptance:string;timeoutMs:number;maxAttempts:number}[]};
  status:string;deadline:number|null;
  tasks:{id:string;status:string;attempts:number;evidence:string|null;receipt:{summary:string}|null}[];
};

export function GoalApprovalPanel({sessionId,isZh}:{sessionId:string;isZh:boolean}) {
  const [goals,setGoals]=useState<Goal[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState<string[]>([]);
  const [expanded,setExpanded]=useState<string|null>(null);
  useEffect(()=>{
    let live=true, loading=false;
    setGoals([]);setError(null);setExpanded(null);setBusy([]);
    const refresh=async()=>{
      if(loading)return;
      loading=true;
      try {
        const result=await fetchJson<{goals:Goal[]}>("/goals?sessionId="+encodeURIComponent(sessionId));
        if(live)setGoals(result.goals);
      } catch(e) {if(live)setError(String(e));}
      finally{loading=false;}
    };
    void refresh();
    const timer=window.setInterval(()=>void refresh(),2000);
    return()=>{live=false;window.clearInterval(timer);};
  },[sessionId]);
  async function act(goal:Goal, action:string, body?:unknown) {
    const key=goal.plan.id+"/"+action;
    setBusy(items=>[...items,key]);setError(null);
    try {
      const updated=await postApi<Goal>("/goals/"+encodeURIComponent(goal.plan.id)+"/"+action,body);
      setGoals(items=>items.map(item=>item.plan.id===updated.plan.id?updated:item));
    } catch(e){setError(String(e));}
    finally{setBusy(items=>items.filter(item=>item!==key));}
  }
  if(!goals.length&&!error)return null;
  const label=(zh:string,en:string)=>isZh?zh:en;
  const button="rounded border border-border/50 px-2 py-1 text-xs hover:bg-muted disabled:opacity-40";
  return <section className="shrink-0 border-b border-border/40 px-4 py-2 text-sm max-h-[45vh] overflow-y-auto" aria-label={label("目标任务","Goals")}>
    {error&&<div role="alert" className="text-destructive text-xs">{error}</div>}
    {goals.map(goal=>{
      const id=goal.plan.id;
      const active=goal.tasks.some(t=>t.status==="running"||t.status==="verifying");
      const uncertain=goal.tasks.some(t=>t.status==="paused");
      const running=busy.includes(id+"/run");
      const changing=busy.some(k=>k.startsWith(id+"/")&&k!==id+"/run");
      return <div key={id} className="py-2 border-b border-border/20 last:border-0">
        <button type="button" className="w-full text-left flex items-center justify-between gap-2" aria-expanded={expanded===id} onClick={()=>setExpanded(expanded===id?null:id)}>
          <span className="truncate font-medium">{goal.plan.goal}</span>
          <span className="text-xs text-muted-foreground shrink-0">{goal.tasks.filter(t=>t.status==="committed").length}/{goal.tasks.length} · {goal.status}</span>
        </button>
        {expanded===id&&<div className="mt-2 space-y-2">
          <p className="text-xs text-muted-foreground">{label("批准前请核对任务、参数和验收条件。执行凭据验证不等同于语义质量验收。","Review tasks, parameters and acceptance criteria. Semantic review requires exact evidence; an insufficient result pauses the goal.")}</p>
          {goal.plan.nodes.map(node=>{
            const task=goal.tasks.find(t=>t.id===node.id);
            return <div key={node.id} className="rounded border border-border/40 p-2 text-xs space-y-1">
              <p className="font-medium">{node.id} · {node.capabilityId}/{node.actionId} · {node.risk} · {task?.status}</p>
              <p>{node.acceptance}</p>
              <p className="text-muted-foreground">{label("依赖","Dependencies")}: {node.dependsOn.join(", ")||"—"} · {label("优先级","Priority")}: {node.priority??0} · {node.timeoutMs} ms</p>
              <pre className="whitespace-pre-wrap break-all">{JSON.stringify({parameters:node.parameters,inputs:node.inputs},null,2)}</pre>
              {task?.evidence&&<p className="break-all">{task.evidence}</p>}
              {task?.receipt&&<p>{task.receipt.summary}</p>}
              {task&&["running","verifying","paused"].includes(task.status)&&!running&&<button className={button} disabled={changing} onClick={()=>void act(goal,"recover/"+encodeURIComponent(node.id))}>{label("恢复凭据","Recover receipt")}</button>}
            </div>;
          })}
          <div className="flex flex-wrap gap-2">
            {goal.status==="draft"&&<button className={button} disabled={changing} onClick={()=>void act(goal,"approve",goal.plan)}>{label("批准计划","Approve plan")}</button>}
            {goal.status==="approved"&&<><button className={button} disabled={changing||running||active} onClick={()=>void act(goal,"run")}>{label("开始执行","Run")}</button><button className={button} disabled={changing} onClick={()=>void act(goal,"pause")}>{label("暂停","Pause")}</button></>}
            {goal.status==="paused"&&<button className={button} disabled={changing||running||active||uncertain} onClick={()=>void act(goal,"resume")}>{label("恢复调度","Resume")}</button>}
            {goal.status==="paused"&&!uncertain&&!active&&<button className={button} disabled={changing||running} onClick={()=>void act(goal,"replan")}>{label("\u91cd\u65b0\u89c4\u5212","Replan")}</button>}
            {!["completed","cancelled"].includes(goal.status)&&<button className={button} disabled={changing||running||active} onClick={()=>{
              if (!uncertain || window.confirm(label("放弃未解决的任务？已经发生的写入不会撤销，执行凭据和审计记录将保留。","Abandon unresolved tasks? Existing writes are not rolled back; receipts and audit history are retained.")))
                void act(goal,"cancel",uncertain?{abandonUnresolved:true}:undefined);
            }}>{goal.status==="draft"?label("拒绝","Reject"):uncertain?label("放弃目标","Abandon goal"):label("取消","Cancel")}</button>}
          </div>
        </div>}
      </div>;
    })}
  </section>;
}
