import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CapabilityRegistry, CreativeEpisodeStore, CreativeHarnessRuntime, createBuiltInWorkProfileRegistry, createInitialWorkManifestWrite, createReplaceWorkArtifactTool, loadWorkManifest } from "../packages/core/dist/harness/index.js";
import { GoalStore } from "../packages/core/dist/harness/goal-store.js";
import { GoalRuntime } from "../packages/core/dist/harness/goal-runtime.js";
import { actionTool, registerToolCapability } from "../packages/core/dist/harness/tool-capability.js";
import { commitAtomicFileSet } from "../packages/core/dist/utils/atomic-file-set.js";
import { readArtifactRevision } from "../packages/core/dist/harness/artifact-reader.js";

function openRuntime(root) {
  const path=join(root,".inkos","harness.sqlite");
  const store=new GoalStore(path), episodes=new CreativeEpisodeStore(path);
  const registry=new CapabilityRegistry();
  registerToolCapability(registry,"workspace","Workspace",[actionTool(createReplaceWorkArtifactTool(root,"script"),"recoverable-write")]);
  const runtime=new GoalRuntime(store,new CreativeHarnessRuntime(root,registry,createBuiltInWorkProfileRegistry(),episodes));
  return {store,episodes,runtime,close(){store.close();episodes.close();}};
}

if(process.argv[2]==="worker"){
  const root=process.argv[3], mode=process.argv[4];
  const {store,runtime}=openRuntime(root);
  // Kill the actual process immediately before receipt persistence, after
  // the underlying action and its authoritative episode event committed.
  const crash=()=>{writeSync(2,"crash-boundary:"+mode+"\n");process.kill(process.pid,"SIGKILL");};
  if(mode==="before-receipt") store.recordReceipt=crash;
  await runtime.runNext("goal",async()=>{
    crash();
    throw new Error("unreachable");
  });
  throw new Error("worker unexpectedly returned");
}else{
  for(const mode of ["before-receipt","before-verification"]){
    const root=await mkdtemp(join(tmpdir(),"zhiyuan-crash-"));
    try{
      const writes=[{relativePath:"works/script/source/script.md",content:"# Original\n"}];
      const initial=createInitialWorkManifestWrite({workId:"script",title:"Script",profileId:"script",language:"en",writes});
      await commitAtomicFileSet({rootDir:root,writes:[...writes,initial.write]});
      const artifact=(await loadWorkManifest(root,"script")).artifacts[0];
      const revisionId=artifact.currentRevisionId;
      const db=openRuntime(root);
      db.store.create({id:"goal",goal:"Revise registered script",profileId:"script",workId:"script",maxDurationMs:120000,nodes:[{
        id:"revise",dependsOn:[],capabilityId:"workspace",actionId:"replace_work_artifact",risk:"recoverable-write",
        parameters:{artifactId:artifact.id,expectedRevisionId:revisionId,content:"# Revised\n"},
        inputs:[{workId:"script",artifactId:artifact.id,revisionId}],acceptance:"Check exact registered manuscript",maxAttempts:2,timeoutMs:60000,
      }]});
      db.runtime.approve("goal");db.close();
      const child=spawn(process.execPath,[fileURLToPath(import.meta.url),"worker",root,mode],{stdio:["ignore","pipe","pipe"]});
      let stderr="";child.stderr.on("data",chunk=>stderr+=chunk);
      const [code,signal]=await once(child,"close");
      assert.ok(stderr.includes("crash-boundary:"+mode+"\n"),JSON.stringify({mode,code,signal,stderr}));
      if(process.platform==="win32"){assert.equal(code,1);assert.equal(signal,null);}
      else assert.equal(signal,"SIGKILL",JSON.stringify({mode,code,stderr}));
      const reopened=openRuntime(root);
      try{
        const before=reopened.store.require("goal").tasks[0];
        assert.equal(before.attempts,1);
        assert.equal(before.status,mode==="before-receipt"?"running":"verifying");
        assert.equal(Boolean(before.receipt),mode!=="before-receipt");
        const committed=(await loadWorkManifest(root,"script")).artifacts[0];
        assert.equal(committed.revisions.length,2);
        const result=await reopened.runtime.recover("goal","revise",async({result})=>{
          assert.equal(result.artifacts.length,1);
          const source=await readArtifactRevision({projectRoot:root,workId:"script",artifactId:artifact.id,revisionId:result.artifacts[0].revisionId});
          assert.equal(source.bytes.toString("utf8"),"# Revised\n");
          return "Verified committed artifact checksum and content after SIGKILL";
        });
        assert.equal(result.status,"completed");
        assert.equal(result.tasks[0].attempts,1);
        assert.equal((await loadWorkManifest(root,"script")).artifacts[0].revisions.length,2);
        console.log(JSON.stringify({mode,code,signal,before:before.status,receiptBefore:Boolean(before.receipt),after:result.status,attempts:1,revisions:2,duplicateWrites:0}));
      }finally{reopened.close();}
    }finally{await rm(root,{recursive:true,force:true});}
  }
}
