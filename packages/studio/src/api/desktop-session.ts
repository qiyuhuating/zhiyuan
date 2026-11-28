/** Desktop-only access gate. Standalone Studio retains its existing behavior. */
export function createDesktopSessionFetch(
  token: string,
  initialHash: "" | "#/services",
  fetch: (request: Request) => Response | Promise<Response>,
): (request: Request) => Response | Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid desktop session token.");
  const cookieName = "zhiyuan_desktop_session";
  const bootstrapPath = "/__zhiyuan/start/" + token;
  let available = true;
  return (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
      return new Response("Forbidden", { status: 403 });
    }
    if (available && request.method === "GET" && url.pathname === bootstrapPath) {
      available = false;
      // Establish the cookie in a top-level, same-origin document before
      // replacing its URL. Do not forward the one-use token in a referrer.
      return new Response('<!doctype html><meta charset="utf-8"><script>location.replace(' +
        JSON.stringify("/" + initialHash) + ')</script>', {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": cookieName + "=" + token + "; HttpOnly; SameSite=Strict; Path=/",
          "Referrer-Policy": "no-referrer",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'",
        },
      });
    }
    const authorized = (request.headers.get("cookie") ?? "").split(";")
      .some(value => value.trim() === cookieName + "=" + token);
    if (!authorized || url.pathname.startsWith("/__zhiyuan/")) {
      return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    return fetch(request);
  };
}
