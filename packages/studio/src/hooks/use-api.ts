import { useState, useEffect, useCallback, useRef } from "react";
import { localizeKnownRuntimeMessage } from "../lib/error-copy";

const BASE = "/api/v1";
const API_INVALIDATE_EVENT = "inkos:api-invalidate";

declare global {
  interface Window {
    __zhiyuanStartupReads?: Map<string,{createdAt:number;result:Promise<unknown>}>;
  }
}

const initialReads = new Map<string,Promise<unknown>>();

function discardStartupRead(url:string):void {
  if (typeof window !== "undefined") window.__zhiyuanStartupReads?.delete(url);
  initialReads.delete(url);
}

export function initialApiRead<T>(url:string):Promise<T> {
  const pending=initialReads.get(url);
  if(pending) return pending as Promise<T>;
  const prefetch=typeof window !== "undefined" ? window.__zhiyuanStartupReads?.get(url) : undefined;
  if(prefetch) window.__zhiyuanStartupReads?.delete(url);
  const task=(prefetch && Date.now()-prefetch.createdAt<5000
    ? prefetch.result.then(value=>value ?? fetchJson<T>(url))
    : fetchJson<T>(url));
  initialReads.set(url,task);
  const release=()=>{if(initialReads.get(url)===task)initialReads.delete(url);};
  void task.then(release,release);
  return task as Promise<T>;
}

interface ApiInvalidateDetail {
  readonly paths: ReadonlyArray<string>;
}

export function buildApiUrl(path: string): string | null {
  const normalized = String(path ?? "").trim();
  if (!normalized) return null;
  if (normalized.startsWith(`${BASE}/`) || normalized === BASE) {
    return normalized;
  }
  return normalized.startsWith("/") ? `${BASE}${normalized}` : `${BASE}/${normalized}`;
}

export function deriveInvalidationPaths(path: string): ReadonlyArray<string> {
  const normalized = buildApiUrl(path);
  if (!normalized) return [];

  if (
    normalized === "/api/v1/books/create" ||
    normalized === "/api/v1/fanfic/init" ||
    normalized === "/api/v1/spinoff/init" ||
    normalized === "/api/v1/imitation/init"
  ) {
    return ["/api/v1/books"];
  }

  if (normalized === "/api/v1/project") {
    return ["/api/v1/project"];
  }

  if (normalized.startsWith("/api/v1/project/")) {
    return ["/api/v1/project", normalized];
  }

  const bookAction = normalized.match(/^\/api\/v1\/books\/([^/]+)\/write-next$/);
  if (bookAction) {
    return ["/api/v1/books", `/api/v1/books/${bookAction[1]}`];
  }

  if (/^\/api\/v1\/daemon\/(start|stop)$/.test(normalized)) {
    return ["/api/v1/daemon"];
  }

  return [];
}

export function invalidateApiPaths(paths: ReadonlyArray<string>): void {
  if (!paths.length || typeof window === "undefined") {
    return;
  }

  for (const path of paths) discardStartupRead(path);
  window.dispatchEvent(new CustomEvent<ApiInvalidateDetail>(API_INVALIDATE_EVENT, {
    detail: { paths: [...new Set(paths)] },
  }));
}

async function readErrorMessage(res: Response): Promise<string> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const json = await res.json() as { error?: unknown };
      if (typeof json.error === "string" && json.error.trim()) {
        return localizeKnownRuntimeMessage(json.error);
      }
      if (
        json.error &&
        typeof json.error === "object" &&
        "message" in json.error &&
        typeof (json.error as { message?: unknown }).message === "string" &&
        (json.error as { message: string }).message.trim()
      ) {
        return localizeKnownRuntimeMessage((json.error as { message: string }).message);
      }
    } catch {
      // fall through
    }
  }
  return localizeKnownRuntimeMessage(`${res.status} ${res.statusText}`.trim());
}

export class ApiResponseError extends Error {
  constructor(message: string, readonly status: number, readonly payload: unknown) { super(message); }
}

export async function fetchJson<T>(
  path: string,
  init: RequestInit = {},
  deps?: { readonly fetchImpl?: typeof fetch },
): Promise<T> {
  const url = buildApiUrl(path);
  if (!url) {
    throw new Error("API path is required");
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const res = await fetchImpl(url, init);

  if (!res.ok) {
    const payload = await res.clone().json().catch(() => undefined);
    throw new ApiResponseError(await readErrorMessage(res), res.status, payload);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await res.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  return await res.json() as T;
}

export function useApi<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const generation = useRef(0);
  const fetchData = useCallback(async (initial: boolean) => {
    const current = ++generation.current;
    const url = buildApiUrl(path);
    if (!url) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      if (!initial) discardStartupRead(url);
      const json = await (initial ? initialApiRead<T>(url) : fetchJson<T>(url));
      if (generation.current === current) setData(json);
    } catch (e) {
      if (generation.current === current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }, [path]);

  const refetch = useCallback(() => fetchData(false), [fetchData]);

  useEffect(() => {
    void fetchData(true);
    return () => { generation.current++; };
  }, [fetchData]);

  useEffect(() => {
    const url = buildApiUrl(path);
    if (!url || typeof window === "undefined") {
      return;
    }

    const handleInvalidate = (event: Event) => {
      const detail = (event as CustomEvent<ApiInvalidateDetail>).detail;
      if (!detail?.paths.includes(url)) return;
      void refetch();
    };

    window.addEventListener(API_INVALIDATE_EVENT, handleInvalidate);
    return () => {
      window.removeEventListener(API_INVALIDATE_EVENT, handleInvalidate);
    };
  }, [path, refetch]);

  return { data, loading, error, refetch, mutate: setData };
}

export async function postApi<T>(path: string, body?: unknown): Promise<T> {
  const result = await fetchJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  invalidateApiPaths(deriveInvalidationPaths(path));
  return result;
}

export async function putApi<T>(path: string, body?: unknown): Promise<T> {
  const result = await fetchJson<T>(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  invalidateApiPaths(deriveInvalidationPaths(path));
  return result;
}
