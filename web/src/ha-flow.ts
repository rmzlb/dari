/* Home Assistant config flows (built-in hub or the home's own HA): one dialog that walks HA's steps. */
import { homeApi, send } from "./api";
import { esc, ic } from "./ui";

interface FlowField {
  name: string; type?: string; required?: boolean; default?: unknown; options?: unknown;
  selector?: Record<string, { type?: string; options?: unknown } | null>;
  description?: { suggested_value?: unknown };
}
interface FlowStep {
  type: string; flow_id?: string; data_schema?: FlowField[]; errors?: Record<string, string> | null;
  reason?: string; url?: string; menu_options?: string[] | Record<string, string>;
}

const LABELS: Record<string, string> = {
  username: "Identifiant", password: "Mot de passe", email: "Email", host: "Adresse IP ou hôte", port: "Port",
  pin: "Code PIN", code: "Code", api_key: "Clé API", token: "Jeton", name: "Nom", region: "Région", country: "Pays",
};
const REASONS: Record<string, string> = {
  invalid_auth: "Identifiants refusés", cannot_connect: "Connexion impossible", unknown: "Erreur inconnue",
  invalid_host: "Hôte invalide", timeout_connect: "Délai dépassé", already_configured: "Déjà connecté",
  already_in_progress: "Connexion déjà en cours", no_devices_found: "Aucun appareil trouvé",
};
const label = (n: string) => LABELS[n] ?? n.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const reason = (r?: string) => (r ? REASONS[r] ?? r.replace(/_/g, " ") : "");

type Kind = "select" | "boolean" | "number" | "secret" | "text";

function kindOf(f: FlowField): Kind {
  const sel = f.selector ?? {};
  if (f.type === "select" || "select" in sel) return "select";
  if (f.type === "boolean" || "boolean" in sel) return "boolean";
  if (f.type === "integer" || f.type === "float" || "number" in sel) return "number";
  if (sel.text?.type === "password" || /pass|token|secret|key|pin|code/i.test(f.name)) return "secret";
  return "text";
}

function optionsOf(f: FlowField): [string, string][] {
  const raw = f.selector?.select?.options ?? f.options;
  if (Array.isArray(raw)) {
    return raw.map((o): [string, string] => {
      if (Array.isArray(o)) return [String(o[0]), String(o[1] ?? o[0])];
      if (o && typeof o === "object") {
        const { value, label: l } = o as { value: unknown; label?: unknown };
        return [String(value), String(l ?? value)];
      }
      return [String(o), String(o)];
    });
  }
  return raw && typeof raw === "object" ? Object.entries(raw as Record<string, unknown>).map(([v, l]) => [v, String(l)]) : [];
}

function fieldHtml(f: FlowField): string {
  const kind = kindOf(f), def = String(f.default ?? f.description?.suggested_value ?? "");
  const name = esc(f.name), lab = `${esc(label(f.name))}${f.required ? " *" : ""}`;
  if (kind === "boolean") return `<label class="wide fl-chk"><input type="checkbox" data-fl="${name}" data-k="boolean" ${def === "true" ? "checked" : ""} /> ${lab}</label>`;
  if (kind === "select") {
    const opts = optionsOf(f).map(([v, l]) => `<option value="${esc(v)}" ${v === def ? "selected" : ""}>${esc(l)}</option>`).join("");
    return `<label class="wide">${lab}<select data-fl="${name}" data-k="select">${opts}</select></label>`;
  }
  const type = kind === "secret" ? "password" : kind === "number" ? "number" : "text";
  return `<label class="wide">${lab}<input type="${type}" data-fl="${name}" data-k="${kind}" value="${esc(def)}" autocomplete="off" spellcheck="false" /></label>`;
}

function collect(box: HTMLElement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  box.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-fl]").forEach((el) => {
    const k = el.dataset.fl!, kind = el.dataset.k;
    if (kind === "boolean") out[k] = (el as HTMLInputElement).checked;
    else if (el.value !== "") out[k] = kind === "number" ? Number(el.value) : el.value;
  });
  return out;
}

export class HaFlow {
  private dlg: HTMLDialogElement;
  private flowId = "";
  private title = "";

  constructor(private homeId: string, private onDone: () => void) {
    this.dlg = document.createElement("dialog");
    this.dlg.className = "wz";
    this.dlg.setAttribute("aria-label", "Connecter un équipement");
    this.dlg.addEventListener("click", this.onClick);
    this.dlg.addEventListener("close", () => this.abort());
    document.body.appendChild(this.dlg);
  }

  destroy(): void {
    this.abort();
    this.dlg.remove();
  }

  async open(handler: string, title: string): Promise<void> {
    this.abort();
    this.title = title;
    this.paint('<span class="s">Ouverture…</span>', "");
    if (!this.dlg.open) this.dlg.showModal();
    const r = await send<FlowStep>("POST", homeApi(this.homeId, "/ha/flow/start"), { handler });
    if (!r.ok || !r.data?.flow_id) return this.paint(`<p class="warn">${ic("alert", 14)}${esc(r.error ?? "Module indisponible")}</p>`, "");
    this.flowId = r.data.flow_id;
    this.show(r.data);
  }

  private abort(): void {
    if (!this.flowId) return;
    void send("DELETE", homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`));
    this.flowId = "";
  }

  private paint(body: string, submit: string): void {
    this.dlg.innerHTML = `<div class="wz-box">
      <div class="dt-h"><b>${esc(this.title)}</b><button type="button" class="ibtn" data-fl-close aria-label="Fermer">${ic("x", 15)}</button></div>
      ${body}
      ${submit ? `<div class="acts"><button type="button" class="btn pri" data-fl-submit>${esc(submit)}</button><span class="msg" data-b="fl-msg"></span></div>` : ""}
    </div>`;
  }

  private show(st: FlowStep): void {
    if (st.type === "create_entry") {
      this.flowId = "";
      this.dlg.close();
      return this.onDone();
    }
    if (st.type === "abort") {
      this.flowId = "";
      return this.paint(`<p class="warn">${ic("alert", 14)}${esc(reason(st.reason) || "Configuration interrompue")}</p>`, "");
    }
    if (st.type === "external") {
      return this.paint(`<a class="btn" href="${esc(st.url ?? "#")}" target="_blank" rel="noopener">${ic("ext", 14)} Autoriser l’accès</a><span class="s">Revenez ici une fois l’accès accordé.</span>`, "Continuer");
    }
    if (st.type === "menu") {
      const opts = Array.isArray(st.menu_options) ? st.menu_options.map((o) => [o, label(o)]) : Object.entries(st.menu_options ?? {});
      return this.paint(`<div class="fl-menu">${opts.map(([v, l]) => `<button type="button" class="btn" data-next="${esc(v)}">${esc(l)}</button>`).join("")}</div>`, "");
    }
    const errs = Object.values(st.errors ?? {}).map(reason).filter(Boolean).join(" · ");
    const fields = (st.data_schema ?? []).map(fieldHtml).join("");
    this.paint(`${fields ? `<div class="form">${fields}</div>` : '<span class="s">Aucun champ requis.</span>'}${errs ? `<p class="warn">${ic("alert", 14)}${esc(errs)}</p>` : ""}`, st.type === "progress" ? "Continuer" : "Connecter");
  }

  private async submit(data: Record<string, unknown>, btn: HTMLButtonElement): Promise<void> {
    if (!this.flowId) return;
    btn.disabled = true;
    const r = await send<FlowStep>("POST", homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`), data);
    btn.disabled = false;
    if (!r.ok || !r.data) {
      const msg = this.dlg.querySelector('[data-b="fl-msg"]');
      if (msg) msg.textContent = r.error ?? "Échec";
      return;
    }
    this.show(r.data);
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    if (t === this.dlg || t.closest("[data-fl-close]")) return this.dlg.close();
    const next = t.closest<HTMLButtonElement>("[data-next]");
    if (next) return void this.submit({ next_step_id: next.dataset.next }, next);
    const sub = t.closest<HTMLButtonElement>("[data-fl-submit]");
    if (sub) void this.submit(collect(this.dlg), sub);
  };
}
