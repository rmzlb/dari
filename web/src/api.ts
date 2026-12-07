/* Thin fetch wrappers with hard timeouts so no slow request can ever hang the UI. */

function withTimeout(ms: number, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  const tid = window.setTimeout(() => ac.abort(), ms);
  const onOuter = () => ac.abort();
  if (outer) {
    if (outer.aborted) ac.abort();
    else outer.addEventListener("abort", onOuter, { once: true });
  }
  return {
    signal: ac.signal,
    done: () => {
      window.clearTimeout(tid);
      if (outer) outer.removeEventListener("abort", onOuter);
    },
  };
}

export async function getJSON<T>(url: string, signal?: AbortSignal, timeoutMs = 12_000): Promise<T | null> {
  const t = withTimeout(timeoutMs, signal);
  try {
    const r = await fetch(url, { signal: t.signal, headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    const ct = r.headers.get("content-type") || "";
    if (!ct.includes("json")) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  } finally {
    t.done();
  }
}

export interface SendResult<T> { ok: boolean; status: number; data: T | null; error: string | null; }

export async function send<T = unknown>(
  method: "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
  timeoutMs = 20_000,
): Promise<SendResult<T>> {
  const t = withTimeout(timeoutMs);
  try {
    const r = await fetch(url, {
      method,
      signal: t.signal,
      headers: body === undefined ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    const info = data as { error?: string; message?: string } | null;
    const error = r.ok ? null : info?.error || info?.message || `Erreur ${r.status}`;
    return { ok: r.ok, status: r.status, data: data as T | null, error };
  } catch {
    return { ok: false, status: 0, data: null, error: "Serveur injoignable ou délai dépassé" };
  } finally {
    t.done();
  }
}

export const homeApi = (id: string, path = ""): string => `/api/homes/${encodeURIComponent(id)}${path}`;
