import type { HookRecord } from "../models/runtime-state.js";

export interface HookGraphIssue {
  code: string;
  hookId: string;
  message: string;
}

/** Explicit prerequisites, never dependencies inferred from similarity. */
export class HookDependencyIndex {
  readonly byId: ReadonlyMap<string, HookRecord>;
  readonly issues: readonly HookGraphIssue[];
  private readonly order: readonly string[];

  constructor(hooks: readonly HookRecord[]) {
    const byId = new Map(hooks.map(hook=>[hook.hookId,hook]));
    const issues: HookGraphIssue[] = [];
    const indegree = new Map<string,number>();
    const dependents = new Map<string,string[]>();
    for (const hook of byId.values()) {
      const dependencies = hook.dependsOn ?? [];
      const unique = new Set(dependencies);
      if (unique.size !== dependencies.length) issues.push({code:"duplicate_hook_dependency",hookId:hook.hookId,message:"Repeated prerequisite: "+hook.hookId});
      let count=0;
      for (const dependency of unique) {
        if (!byId.has(dependency)) {
          issues.push({code:"unknown_hook_dependency",hookId:hook.hookId,message:"Unknown prerequisite "+dependency+" for "+hook.hookId});
          continue;
        }
        count++;
        const next = dependents.get(dependency) ?? [];
        next.push(hook.hookId);
        dependents.set(dependency,next);
      }
      indegree.set(hook.hookId,count);
    }
    const order = [...byId.keys()].filter(id=>indegree.get(id)===0);
    for (let i=0;i<order.length;i++) {
      for (const id of dependents.get(order[i]!) ?? []) {
        const remaining=indegree.get(id)!-1;
        indegree.set(id,remaining);
        if (remaining===0) order.push(id);
      }
    }
    if (order.length!==byId.size) {
      const blocked=[...indegree].filter(([,count])=>count>0).map(([id])=>id);
      issues.push({code:"hook_dependency_cycle",hookId:blocked[0]!,message:"Cyclic or cycle-dependent hooks: "+blocked.join(", ")});
    }
    this.byId=byId;
    this.issues=issues;
    this.order=order;
  }

  blockedBy(id:string): HookRecord[] {
    const hook=this.byId.get(id);
    if (!hook) throw new Error("Unknown hook "+id);
    return (hook.dependsOn ?? []).map(dep=>{
      const prerequisite=this.byId.get(dep);
      if (!prerequisite) throw new Error("Unknown prerequisite "+dep);
      return prerequisite;
    }).filter(prerequisite=>prerequisite.status!=="resolved");
  }

  /** Return only the requested hooks and explicit transitive prerequisites, in prerequisite-first order. */
  dependencyClosure(ids:readonly string[]): HookRecord[] {
    if (this.issues.length) throw new Error(this.issues[0]!.message);
    const seen=new Set<string>(), queue=[...ids];
    for(let i=0;i<queue.length;i++) {
      const id=queue[i]!;
      if(seen.has(id)) continue;
      const hook=this.byId.get(id);
      if(!hook) continue;
      seen.add(id);
      for(const dependency of hook.dependsOn ?? []) queue.push(dependency);
    }
    return this.order.filter(id=>seen.has(id)).map(id=>this.byId.get(id)!);
  }
}
