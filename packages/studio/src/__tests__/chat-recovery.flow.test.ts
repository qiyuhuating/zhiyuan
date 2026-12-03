import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, describe } from "vitest";
import { readTranscriptEvents, evictAgentCache, createWorkManifest, saveWorkManifest, loadWorkManifest, syncWorkSourceArtifacts, createInitialWorkManifestWrite, commitAtomicFileSet } from "@actalk/inkos-core";
import { createStudioServer } from "../api/server.js";
import { ChatRequestStore, settledChatStatus } from "../api/chat-request-store.js";

it("keeps a completed response or ambiguous effect authoritative after a late stop",()=>{
  expect(settledChatStatus(true,undefined)).toBe("completed");
  expect(settledChatStatus(true,{code:"ACTION_EFFECT_UNCONFIRMED",message:"check the Work"})).toBe("failed");
  expect(settledChatStatus(true,{code:"CHAT_REQUEST_FAILED",message:"stopped"})).toBe("cancelled");
});

it("retains a failed submission across server recreation and exposes an interrupted request without replaying it", async () => {
  const root = await mkdtemp(join(tmpdir(), "inkos-chat-recovery-"));
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Exercise the actual HTTP adapter. */ }
    calls++;
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "fixture_unavailable", message: "Fixture rejected the request." } }));
  });
  try {
    upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
    const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
    await mkdir(join(root, ".inkos"));
    await writeFile(join(root, "inkos.json"), JSON.stringify({ name: "fixture", version: "0.1.0", language: "en", llm: {
      defaultModel: "fixture-model", services: [{ service: "custom", name: "fixture", baseUrl, apiFormat: "chat", stream: false, models: ["fixture-model"] }],
    } }));
    await writeFile(join(root, ".inkos/secrets.json"), JSON.stringify({ services: { "custom:fixture": { apiKey: "fixture" } } }));
    const app = createStudioServer({} as never, root);
    const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const { session } = await (await app.request("/api/v1/sessions", post({ sessionKind: "chat" }))).json();
    const instruction = "Summarize the attached note.";
    const attachments = [{ id: "note", filename: "note.txt", mediaType: "text/plain", size: 5, dataUrl: "data:text/plain;base64,aGVsbG8=" }];
    const response = await app.request("/api/v1/agent", post({ instruction, sessionId: session.sessionId, clientRequestId: "recovery-request",
      sessionKind: "chat", requestedSkills: [], disabledSkills: ["inkos-story-review"], attachments,
      service: "custom:fixture", model: "fixture-model" }));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(calls).toBe(1);
    const transcript = await readTranscriptEvents(root, session.sessionId);
    const userEvent = transcript.find(event => event.type === "message" && event.role === "user");
    expect(userEvent?.type === "message" && userEvent.display?.userInput).toEqual({
      text: instruction, language: "en", attachments: [{ filename: "note.txt" }],
    });
    const rawUserMessage = JSON.stringify(userEvent?.type === "message" ? userEvent.message : null);
    const recreated = createStudioServer({} as never, root);
    const detail = await (await recreated.request(`/api/v1/sessions/${session.sessionId}`)).json();
    expect(detail.chatRequest).toMatchObject({ requestId: "recovery-request", status: "failed",
      error: { code: "AGENT_LLM_ERROR" }, retry: { text: instruction, options: { attachments, disabledSkills: ["inkos-story-review"] } } });
    expect(calls).toBe(1);
    expect(detail.session.messages[0].content.split("\n")[0]).toBe(instruction);
    const restoredTranscript = await readTranscriptEvents(root, session.sessionId);
    const restoredUser = restoredTranscript.find(event => event.type === "message" && event.role === "user");
    expect(JSON.stringify(restoredUser?.type === "message" ? restoredUser.message : null)).toBe(rawUserMessage);

    // A process can disappear after saving its submission but before terminal persistence.
    const store = new ChatRequestStore(root);
    await store.save({ ...detail.chatRequest, status: "running", completedAt: undefined, error: undefined });
    const restarted = createStudioServer({} as never, root);
    const interrupted = await (await restarted.request(`/api/v1/sessions/${session.sessionId}`)).json();
    expect(interrupted.chatRequest).toMatchObject({ status: "failed", error: { code: "CHAT_REQUEST_INTERRUPTED" }, retry: detail.chatRequest.retry });
    expect(calls).toBe(1);
    await restarted.request(`/api/v1/sessions/${session.sessionId}`, { method: "DELETE" });
    expect(await store.load(session.sessionId)).toBeNull();
  } finally {
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

describe('agent-completion.flow', () => {
  it("keeps answered and blocked outcomes distinct through API delivery and session reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-api-completion-"));
    const outcomes = [{ status: "answered", message: "A concise answer." }, { status: "blocked", message: "The requested source is unavailable." }];
    let calls = 0;
    let sessionId: string | undefined;
    const upstream = createServer(async (request, response) => {
      for await (const _chunk of request) {}
      const outcome = outcomes[calls++];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: `finish-${calls}`, type: "function",
        function: { name: "finish_turn", arguments: JSON.stringify(outcome) } }] } }] }));
    });
    upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
    try {
      const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
      await mkdir(join(root, ".inkos"));
      await writeFile(join(root, "inkos.json"), JSON.stringify({ name: "fixture", version: "0.1.0", language: "en", llm: {
        defaultModel: "fixture-model", services: [{ service: "custom", name: "fixture", baseUrl, apiFormat: "chat", stream: false, models: ["fixture-model"] }],
      } }));
      await writeFile(join(root, ".inkos/secrets.json"), JSON.stringify({ services: { "custom:fixture": { apiKey: "fixture" } } }));
      const app = createStudioServer({} as never, root);
      const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const { session } = await (await app.request("/api/v1/sessions", post({ sessionKind: "chat" }))).json();
      sessionId = session.sessionId;
      const firstRequest={sessionId:session.sessionId,instruction:"Explain a scene.",clientRequestId:"lost-http-reply",
        model:"fixture-model",service:"custom:fixture"};
      const first = await app.request("/api/v1/agent", post(firstRequest));
      expect(first.status,await first.clone().text()).toBe(200);
      expect(await first.json()).toMatchObject({completionStatus:"answered",response:outcomes[0].message,
        session:{sessionId:session.sessionId}});
      const savedTitle=await(await app.request(`/api/v1/sessions/${session.sessionId}`)).json();
      expect(savedTitle.session.title).toBe("Explain a scene.");
      // Simulate a client that did not receive this response, even across a server restart.
      const recreated=createStudioServer({} as never,root);
      const duplicate=await recreated.request("/api/v1/agent",post(firstRequest));
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({error:{code:"CHAT_REQUEST_REPLAYED"},chatRequest:{requestId:"lost-http-reply",status:"completed"}});
      expect(calls).toBe(1);
      expect((await readTranscriptEvents(root,session.sessionId)).filter(e=>e.type==="request_started")).toHaveLength(1);
      const second = await recreated.request("/api/v1/agent", post({ sessionId: session.sessionId, instruction: "Use the missing source.", clientRequestId:"second", model: "fixture-model", service: "custom:fixture" }));
      expect(second.status).toBe(422);
      expect(await second.json()).toMatchObject({ completionStatus: "blocked", error: { code: "AGENT_TASK_INCOMPLETE" } });
      const again=createStudioServer({} as never,root);
      const olderReplay=await again.request("/api/v1/agent",post(firstRequest));
      expect(olderReplay.status).toBe(409);
      expect(await olderReplay.json()).toMatchObject({error:{code:"CHAT_REQUEST_REPLAYED"}});
      const detail = await (await recreated.request(`/api/v1/sessions/${session.sessionId}`)).json();
      expect(detail.chatRequest).toMatchObject({ requestId:"second",status: "failed", completionStatus: "blocked", error: { code: "AGENT_TASK_INCOMPLETE" }, retry: { text: "Use the missing source." } });
      expect(detail.session.messages.filter((m: { role: string }) => m.role === "assistant").map((m: { content: string }) => m.content)).toEqual(outcomes.map(x => x.message));
      expect(calls).toBe(2);
    } finally {
      if (sessionId) evictAgentCache(sessionId);
      upstream.closeAllConnections(); await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);
});

describe('retry-revision-baseline.flow', () => {
  it('keeps the original revision across a failed write, server recreation and native retry, while a new request gets a new baseline',async()=>{
   const root=await mkdtemp(join(tmpdir(),'inkos-retry-baseline-'));let phase:'first'|'retry'|'fresh'|'unconfirmed'='first',mainCalls=0,artifactId='',initialRevision='',uncertainRevision='';const reviews:any[]=[];
   let sessionId:string|undefined;
   const upstream=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const send=(name:string,args:unknown)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:'call-'+Date.now(),type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]}));};
    if(body.tools[0].function.name==='submit_artifact_review'){
     const input=JSON.parse(body.messages.findLast((m:any)=>m.role==='user').content);reviews.push(input);
     send('submit_artifact_review',{summary:'Recorded comparison.',observations:[{category:'scope',assessment:'issue',code:'FIXTURE_SCOPE',summary:'A protected first paragraph changed.',sourceRefs:[{sourceId:input.sources[0].sourceId,startLine:1,endLine:1},{sourceId:input.comparison.sourceId,startLine:1,endLine:1}]}]});return;
    }
    if(phase==='first'){
     if(mainCalls++===0)send('workspace__replace_work_artifact',{path:'source/script.md',content:'Eli closes the gallery.\n\nThe visitor waits by the door.\n',expectedRevisionId:initialRevision});
     else{res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Fixture transport failure after persisted edit.'}}));}return;
    }
    if(phase==='retry'&&mainCalls++===0){send('workspace__review_work_artifact',{artifactId,instruction:'Review the current revision against the original request.'});return;}
    if(phase==='unconfirmed'&&mainCalls++===0){
     send('workspace__replace_work_artifact',{path:'source/script.md',content:'The curtain rises.\n\nThe gallery is silent.\n',expectedRevisionId:uncertainRevision});return;
    }
    send('finish_turn',{status:'blocked',message:'A protected passage still needs restoration.'});
   });upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
   try{
    await mkdir(join(root,'.inkos'));const baseUrl=`http://127.0.0.1:${(upstream.address() as {port:number}).port}/v1`;
    await writeFile(join(root,'inkos.json'),JSON.stringify({name:'fixture',version:'0.1.0',language:'en',llm:{defaultModel:'fixture',services:[{service:'custom',name:'fixture',baseUrl,apiFormat:'chat',stream:false,models:['fixture']}]}}));
    await writeFile(join(root,'.inkos/secrets.json'),JSON.stringify({services:{'custom:fixture':{apiKey:'fixture'}}}));
    await saveWorkManifest(root,createWorkManifest({id:'gallery',profileId:'script',title:'Gallery',language:'en'}));
    await mkdir(join(root,'works/gallery/source'),{recursive:true});
    const original=await syncWorkSourceArtifacts({projectRoot:root,workId:'gallery',accept:true,writes:[{relativePath:'works/gallery/source/script.md',content:'Nora opens the gallery.\n\nThe visitor waits.\n'}]});artifactId=original.artifacts[0]!.id;initialRevision=original.artifacts[0]!.currentRevisionId!;
    const app=createStudioServer({} as never,root),post=(body:unknown)=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const {session}=await(await app.request('/api/v1/sessions',post({sessionKind:'work',profileId:'script',workId:'gallery'}))).json();
    sessionId=session.sessionId;
    const instruction='Change only the final paragraph; preserve the first paragraph and review the result.',request={sessionId:session.sessionId,instruction,workId:'gallery',profileId:'script',model:'fixture',service:'custom:fixture'};
    const first=await app.request('/api/v1/agent',post({...request,clientRequestId:'first-request'}));expect(first.status).toBeGreaterThanOrEqual(400);
    const afterWrite=await loadWorkManifest(root,'gallery');expect(afterWrite.artifacts[0]!.currentRevisionId).not.toBe(initialRevision);
    const restarted=createStudioServer({} as never,root),detail=await(await restarted.request(`/api/v1/sessions/${session.sessionId}`)).json();
    expect(detail.chatRequest.retry.options.retryOfRequestId).toBe('first-request');expect(detail.chatRequest.baselineWork.artifacts[0].currentRevisionId).toBe(initialRevision);
    phase='retry';mainCalls=0;
    const retry=await restarted.request('/api/v1/agent',post({...request,clientRequestId:'second-request',retryOfRequestId:'first-request'}));expect(retry.status).toBe(422);
    expect(reviews).toHaveLength(1);expect(reviews[0].comparison.before.revisionId).toBe(initialRevision);expect(reviews[0].comparison.after.revisionId).toBe(afterWrite.artifacts[0]!.currentRevisionId);
    const stale=await restarted.request('/api/v1/agent',post({...request,clientRequestId:'stale-attempt',retryOfRequestId:'first-request'}));expect(stale.status).toBe(409);expect((await stale.json()).error.code).toBe('CHAT_RETRY_CONFLICT');
    const retained=await(await restarted.request(`/api/v1/sessions/${session.sessionId}`)).json();expect(retained.chatRequest.requestId).toBe('second-request');expect(retained.chatRequest.baselineWork.artifacts[0].currentRevisionId).toBe(initialRevision);
    phase='fresh';await restarted.request('/api/v1/agent',post({...request,instruction:'Review this current draft.',clientRequestId:'fresh-request'}));
    const fresh=await(await restarted.request(`/api/v1/sessions/${session.sessionId}`)).json();expect(fresh.chatRequest.baselineWork.artifacts[0].currentRevisionId).toBe(afterWrite.artifacts[0]!.currentRevisionId);
    // Work changed, but the audit receipt is rejected. Neither the live nor
    // recovered Studio session should offer an automatic retry.
    phase="unconfirmed";mainCalls=0;uncertainRevision=afterWrite.artifacts[0]!.currentRevisionId!;
    const ledger=new DatabaseSync(join(root,".inkos","harness.sqlite"));
    try{
      ledger.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON creative_episode_events WHEN NEW.type='action-completed' BEGIN SELECT RAISE(ABORT,'fixture rejected action receipt'); END;");
      const ambiguous=await restarted.request("/api/v1/agent",post({...request,instruction:"Update the script.",clientRequestId:"uncertain-action"}));
      const details=await ambiguous.json();
      expect(ambiguous.status,JSON.stringify(details)).toBe(409);
      expect(details.error.code).toBe("ACTION_EFFECT_UNCONFIRMED");
      expect(mainCalls).toBe(1);
      expect((await loadWorkManifest(root,"gallery")).artifacts[0]!.currentRevisionId).not.toBe(uncertainRevision);
      const reopened=createStudioServer({} as never,root);
      const persisted=await(await reopened.request(`/api/v1/sessions/${session.sessionId}`)).json();
      expect(persisted.chatRequest).toMatchObject({requestId:"uncertain-action",status:"failed",error:{code:"ACTION_EFFECT_UNCONFIRMED"}});
      expect(persisted.chatRequest.retry).toBeUndefined();
      const retryUncertain=await reopened.request("/api/v1/agent",post({...request,instruction:"Update the script.",clientRequestId:"unsafe-retry",retryOfRequestId:"uncertain-action"}));
      expect(retryUncertain.status).toBe(409);
      expect((await retryUncertain.json()).error.code).toBe("CHAT_RETRY_CONFLICT");
      expect(mainCalls).toBe(1);
    }finally{ledger.close();}
   }finally{if(sessionId)evictAgentCache(sessionId);upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
  },20000);
});

describe('short-work-session.flow', () => {
  it("runs a book-route session against a short Work with no long-form book.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "inkos-short-session-"));
    let calls = 0;
    const releases: Array<() => void> = [];
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) { /* Consume the real request. */ }
      calls += 1;
      await new Promise<void>(resolve => releases.push(resolve));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "fixture-response", choices: [{ message: { role: "assistant", tool_calls: [{ id: `finish-${calls}`, type: "function", function: { name: "finish_turn", arguments: JSON.stringify({ status: "answered", message: "Ready." }) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    try {
      upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
      const baseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
      await mkdir(join(root, ".inkos"));
      await writeFile(join(root, "inkos.json"), JSON.stringify({ name: "fixture", version: "0.1.0", language: "en", llm: {
        defaultModel: "fixture-model", services: [{ service: "custom", name: "fixture", baseUrl, apiFormat: "chat", stream: false, models: ["fixture-model"] }],
      } }));
      await writeFile(join(root, ".inkos/secrets.json"), JSON.stringify({ services: { "custom:fixture": { apiKey: "fixture" } } }));
      const writes = [{ relativePath: "works/short/source/brief.md", content: "A short story." }];
      const initial = createInitialWorkManifestWrite({ workId: "short", title: "Short", profileId: "short-fiction", language: "en", writes });
      await commitAtomicFileSet({ rootDir: root, writes: [...writes, initial.write] });
      const app = createStudioServer({} as never, root);
      const sessionResponse = await app.request("/api/v1/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bookId: "short", workId: "short", sessionKind: "book", modelOverride: "fixture-model", serviceOverride: "custom:fixture" }) });
      expect(sessionResponse.status).toBe(200);
      const { session } = await sessionResponse.json();
      const payload =  { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction: "Say you are ready; do not create or edit anything.", activeBookId: "short", workId: "short", profileId: "short-fiction", sessionKind: "book", sessionId: session.sessionId, service: "custom:fixture", model: "fixture-model" }) };
      const run = app.request("/api/v1/agent", payload);
      await expect.poll(() => calls).toBe(1);
      const detail = await (await app.request(`/api/v1/sessions/${session.sessionId}`)).json();
      expect(detail.chatRequest).toMatchObject({ sessionId: session.sessionId, status: "running" });
      const duplicate = await app.request("/api/v1/agent", payload);
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ error: { code: "CHAT_REQUEST_ALREADY_RUNNING" } });
      expect(calls).toBe(1);
      releases.shift()!();
      const response = await run;
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.session).toMatchObject({ workId: "short", profileId: "short-fiction" });
      expect((await (await app.request(`/api/v1/sessions/${session.sessionId}`)).json()).chatRequest.status).toBe("completed");
      const secondRun = app.request("/api/v1/agent", payload);
      await expect.poll(() => calls).toBe(2);
      const abort = await app.request(`/api/v1/sessions/${session.sessionId}/abort`, { method: "POST" });
      expect(await abort.json()).toMatchObject({ aborted: true });
      await secondRun;
      expect((await (await app.request(`/api/v1/sessions/${session.sessionId}`)).json()).chatRequest.status).toBe("cancelled");
    } finally {
      for (const release of releases) release();
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);
});
