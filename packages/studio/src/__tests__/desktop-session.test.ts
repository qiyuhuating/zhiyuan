import { describe, expect, it, vi } from "vitest";
import { createDesktopSessionFetch } from "../api/desktop-session.js";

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
});
