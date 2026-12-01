import { describe, expect, it, vi } from "vitest";
import { createDesktopSessionFetch } from "../api/desktop-session.js";
import { startDesktopStudioServer } from "../api/desktop-server.js";
import { mkdtemp, mkdir, writeFile, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initialApiRead } from "../hooks/use-api";

describe("desktop Studio session", () => {
  it("admits only the one-use loopback bootstrap and its subsequent cookie", async () => {
    const token = "a".repeat(64);
    const downstream = vi.fn(() => new Response("studio"));
    const fetch = createDesktopSessionFetch(token, "#/services", downstream);
    const origin = "http://127.0.0.1:49152";
    const cookie = "zhiyuan_desktop_session=" + token;
    expect((await fetch(new Request(origin + "/"))).status).toBe(403);
    expect((await fetch(new Request("http://localhost:49152/__zhiyuan/start/" + token))).status).toBe(403);
    const entry = await fetch(new Request(origin + "/__zhiyuan/start/" + token));
    expect(entry.status).toBe(200);
    expect(entry.headers.get("set-cookie")).toContain(cookie + "; HttpOnly; SameSite=Strict");
    expect(entry.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await entry.text()).toContain('location.replace("/#/services")');
    expect((await fetch(new Request(origin + "/__zhiyuan/start/" + token))).status).toBe(403);
    expect((await fetch(new Request(origin + "/api/v1/books", { headers: { cookie: cookie + "b" } }))).status).toBe(403);
    expect(await (await fetch(new Request(origin + "/api/v1/books", { headers: { cookie } }))).text()).toBe("studio");
    expect(downstream).toHaveBeenCalledTimes(1);
  });
  it("hands off a draft only before bootstrap and does not interpolate executable script", async () => {
    const token = "c".repeat(64);
    const origin = "http://127.0.0.1:49152";
    const fetch = createDesktopSessionFetch(token, "", () => new Response("studio"), "<html><head></head><body>Studio</body></html>");
    const value = { sessionId:"1790000000000-fixture", draft:"中文</script><script>bad()</script>" };
    const request = (headers: Record<string,string>) => new Request(origin+"/__zhiyuan/native-handoff", {
      method:"POST",headers,body:JSON.stringify(value),
    });
    const headers = {cookie:"zhiyuan_desktop_session="+token,"x-zhiyuan-native":"1"};
    expect((await fetch(request({}))).status).toBe(403);
    expect((await fetch(request({...headers,origin}))).status).toBe(403);
    expect((await fetch(request(headers))).status).toBe(204);
    const bootstrap = await fetch(new Request(origin+"/__zhiyuan/start/"+token));
    const html = await bootstrap.text();
    expect(html).not.toContain("</script><script>bad()");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    const setItem = vi.fn(), replaceState = vi.fn();
    new Function("sessionStorage","history",script)({setItem},{replaceState});
    expect(setItem).toHaveBeenCalledWith("zhiyuan.native-handoff",JSON.stringify(value));
    expect(replaceState).toHaveBeenCalledWith(null,"","/");
    expect((await fetch(request(headers))).status).toBe(403);
  });
  it("reuses concurrent initial reads but does not cache completed requests", async () => {
    const payload = {name:"fixture"};
    const requests = vi.fn(async () => Response.json(payload));
    vi.stubGlobal("fetch", requests);
    try {
      const first = initialApiRead("/api/v1/project");
      const second = initialApiRead("/api/v1/project");
      expect(first).toBe(second);
      expect(await first).toEqual(payload);
      expect(requests).toHaveBeenCalledTimes(1);
      expect(await initialApiRead("/api/v1/project")).toEqual(payload);
      expect(requests).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });
  it("serves authenticated assets before initializing the API, then recovers on demand", async () => {
    const root=await mkdtemp(join(tmpdir(),"studio-desktop-start-"));
    const staticDir=join(root,"dist");
    const token="b".repeat(64);
    await mkdir(join(staticDir,"assets"),{recursive:true});
    await writeFile(join(staticDir,"index.html"),"<html><head></head><body><script src='/assets/main.js'></script></body></html>");
    await writeFile(join(staticDir,"assets","main.js"),"export {};");
    const server=await startDesktopStudioServer(root,0,{staticDir,desktopSession:{token,initialHash:""}});
    try {
      const address=server.address();
      if(!address||typeof address==="string")throw Error("Missing listener");
      const url="http://127.0.0.1:"+address.port;
      const start=await fetch(url+"/__zhiyuan/start/"+token);
      const initialHtml=await start.text();
      expect(initialHtml).toContain("history.replaceState(null,'',\"/\")");
      expect(initialHtml).toContain("/assets/main.js");
      expect(initialHtml.indexOf("history.replaceState")).toBeLessThan(initialHtml.indexOf("__zhiyuanStartupReads"));
      expect(initialHtml).not.toContain("location.replace(");
      expect(start.headers.get("cache-control")).toBe("no-store");
      expect((await fetch(url+"/__zhiyuan/start/"+token)).status).toBe(403);
      const cookie=start.headers.get("set-cookie")!.split(";")[0]!;
      expect((await fetch(url+"/assets/main.js")).status).toBe(403);
      expect((await fetch(url+"/assets/main.js",{headers:{cookie,origin:"https://example.org"}})).status).toBe(403);
      expect(await (await fetch(url+"/assets/main.js",{headers:{cookie}})).text()).toBe("export {};");
      expect(await (await fetch(url+"/",{headers:{cookie}})).text()).toContain("__zhiyuanStartupReads");
      // An absent project must not be misreported as initialized.
      expect((await fetch(url+"/api/v1/project",{headers:{cookie}})).status).toBe(500);
      await writeFile(join(root,"inkos.json"),JSON.stringify({name:"fixture",version:"0.1.0",language:"en",llm:{provider:"openai",service:"custom",configSource:"studio",baseUrl:"",model:"",apiFormat:"chat",stream:true}}));
      const [project,books]=await Promise.all([fetch(url+"/api/v1/project",{headers:{cookie}}),fetch(url+"/api/v1/books",{headers:{cookie}})]);
      expect(project.status).toBe(200);
      expect((await project.json() as {name:string}).name).toBe("fixture");
      expect(books.status).toBe(200);
      expect((await books.json() as {books:unknown[]}).books).toEqual([]);
      for (const path of ["/works", "/sessions", "/interactive-films", "/services", "/daemon"]) {
        expect((await fetch(url+"/api/v1"+path,{headers:{cookie}})).status).toBe(200);
      }
      // A single startup scan must preserve the separate API contracts, including
      // incomplete books that have only a manifest.
      const workId="incomplete-book";
      await mkdir(join(root,"works",workId),{recursive:true});
      const now="2026-01-01T00:00:00.000Z";
      await writeFile(join(root,"works",workId,"work.json"),JSON.stringify({version:2,id:workId,title:"Incomplete",profileId:"longform-novel",language:"en",status:"draft",lineage:[],artifacts:[],metadata:{},createdAt:now,updatedAt:now}));
      const read=async (path:string)=>{
        const response=await fetch(url+"/api/v1"+path,{headers:{cookie}});
        expect(response.status).toBe(200);
        return response.json();
      };
      expect((await read("/works")).works).toHaveLength(1);
      const [library,booksList,worksList,filmsList]=await Promise.all([
        read("/startup-library"),read("/books"),read("/works"),read("/interactive-films"),
      ]);
      expect(library).toEqual({books:booksList,works:worksList,films:filmsList});
      expect(library.books.incompleteWorkIds).toEqual([workId]);
      const sessionId="1790000000000-fixture";
      await mkdir(join(root,".inkos","sessions"),{recursive:true});
      await writeFile(join(root,".inkos","sessions",sessionId+".jsonl"),JSON.stringify({version:1,sessionId,seq:1,timestamp:1790000000000,type:"session_created",bookId:null,sessionKind:"chat",profileId:"general",title:"fixture chat",createdAt:1790000000000,updatedAt:1790000000000})+"\n");
      expect((await read("/goals?sessionId="+sessionId)).goals).toEqual([]);
      await expect(access(join(root,".inkos","goals.sqlite"))).rejects.toMatchObject({code:"ENOENT"});
      expect(await read("/services/config")).toMatchObject({service:"custom",defaultModel:null,configSource:"studio"});
      expect((await read("/services/models")).groups).toBeInstanceOf(Array);
      const detail=await fetch(url+"/api/v1/sessions/"+sessionId,{headers:{cookie}});
      expect(detail.status).toBe(200);
      expect((await detail.json() as {session:{title:string}}).session.title).toBe("fixture chat");
      await expect(access(join(root,".inkos","harness.sqlite"))).rejects.toMatchObject({code:"ENOENT"});
      const abort=new AbortController();
      const events=await fetch(url+"/api/v1/events",{headers:{cookie},signal:abort.signal});
      expect(events.status).toBe(200);
      const reader=events.body!.getReader();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ping");
        await expect(access(join(root,".inkos","harness.sqlite"))).rejects.toMatchObject({code:"ENOENT"});
        expect((await fetch(url+"/api/v1/episodes",{headers:{cookie}})).status).toBe(200);
        await expect(access(join(root,".inkos","harness.sqlite"))).resolves.toBeUndefined();
      } finally {
        abort.abort();
        await reader.cancel().catch(()=>{});
      }
    } finally {
      if ("closeAllConnections" in server) server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    }
  },20_000);
});
