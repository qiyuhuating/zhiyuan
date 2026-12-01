/** Desktop-only access gate. Standalone Studio retains its existing behavior. */
export function createDesktopSessionFetch(
  token: string,
  initialHash: "" | "#/services",
  fetch: (request: Request) => Response | Promise<Response>,
  document?: string,
): (request: Request) => Response | Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid desktop session token.");
  const cookieName = "zhiyuan_desktop_session";
  const bootstrapPath = "/__zhiyuan/start/" + token;
  let available = true;
  let handoff: { sessionId: string; draft: string } | undefined;
  return (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
      return new Response("Forbidden", { status: 403 });
    }
    const authorized = (request.headers.get("cookie") ?? "").split(";")
      .some(value => value.trim() === cookieName + "=" + token);
    if (available && authorized && request.method === "POST" && url.pathname === "/__zhiyuan/native-handoff" &&
        !request.headers.has("origin") && request.headers.get("x-zhiyuan-native") === "1") {
      return receiveNativeHandoff(request).then(value => {
        if (!available) return new Response("Forbidden", { status: 403 });
        if (!value) return new Response("Invalid handoff", { status: 400 });
        handoff = value;
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      });
    }
    if (available && request.method === "GET" && url.pathname === bootstrapPath) {
      available = false;
      // Establish the cookie in a top-level, same-origin document before
      // replacing its URL. Do not forward the one-use token in a referrer.
      const payload = handoff;
      handoff = undefined;
      // Escape script terminators and keep the draft out of URLs and logs.
      const store = payload ? "sessionStorage.setItem(\"zhiyuan.native-handoff\"," + JSON.stringify(JSON.stringify(payload)).replace(/</g, "\\u003c") + ");" : "";
      const direct = document?.includes("<head>");
      const destination = JSON.stringify("/" + initialHash);
      const html = direct
        ? document!.replace("<head>", () => "<head><script>" + store + "history.replaceState(null,''," + destination + ");</script>")
        : '<!doctype html><meta charset="utf-8"><script>' + store + 'location.replace(' + destination + ')</script>';
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": cookieName + "=" + token + "; HttpOnly; SameSite=Strict; Path=/",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
          "Content-Security-Policy": direct ? "frame-ancestors 'none'; object-src 'none'; base-uri 'none'" : "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'",
        },
      });
    }
    if (!authorized || url.pathname.startsWith("/__zhiyuan/")) {
      return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    return fetch(request);
  };
}

async function receiveNativeHandoff(request: Request): Promise<{ sessionId: string; draft: string } | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, body = "";
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262144) { await reader.cancel(); return undefined; }
      body += decoder.decode(value, {stream:true});
    }
    const value = JSON.parse(body + decoder.decode());
    if (typeof value?.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.sessionId) ||
        typeof value.draft !== "string" || value.draft.length > 32768) return undefined;
    return {sessionId:value.sessionId,draft:value.draft};
  } catch { return undefined; }
  finally { reader.releaseLock(); }
}
