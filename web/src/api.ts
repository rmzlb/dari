/* Thin fetch wrappers. Errors come back as values so every caller shows them. */

export async function getJSON<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const r = await fetch(url, { signal, headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

export interface SendResult<T> { ok: boolean; status: number; data: T | null; error: string | null; }

export async function send<T = unknown>(method: "POST" | "PUT" | "DELETE", url: string, body?: unknown): Promise<SendResult<T>> {
  try {
    const r = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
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
    return { ok: false, status: 0, data: null, error: "Serveur injoignable" };
  }
}

export const homeApi = (id: string, path = ""): string => `/api/homes/${encodeURIComponent(id)}${path}`;
