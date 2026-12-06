/* Home Assistant native French config flow wizard: form, menu, progress, external OAuth & 2FA. */
import { getJSON, homeApi, send } from "./api";
import { esc, ic } from "./ui";

interface FlowField {
  name: string;
  type?: string;
  required?: boolean;
  default?: unknown;
  options?: unknown;
  selector?: Record<string, { type?: string; options?: unknown; multiple?: boolean } | null>;
  description?: { suggested_value?: unknown };
}

interface FlowStep {
  type: string;
  flow_id?: string;
  step_id?: string;
  handler?: string;
  data_schema?: FlowField[];
  errors?: Record<string, string> | null;
  description_placeholders?: Record<string, string> | null;
  reason?: string;
  url?: string;
  progress_action?: string;
  menu_options?: string[] | Record<string, string>;
}

const FALLBACK_LABELS: Record<string, string> = {
  username: "Identifiant", password: "Mot de passe", email: "Email", host: "Adresse IP ou hôte",
  port: "Port", pin: "Code PIN", code: "Code", api_key: "Clé API", token: "Jeton",
  name: "Nom", region: "Région", country: "Pays",
};

const FALLBACK_REASONS: Record<string, string> = {
  invalid_auth: "Identifiants refusés", cannot_connect: "Connexion impossible",
  unknown: "Erreur inattendue", invalid_host: "Adresse IP ou hôte invalide",
  timeout_connect: "Délai de connexion dépassé", already_configured: "Déjà connecté sur cette maison",
  already_in_progress: "Configuration déjà en cours", no_devices_found: "Aucun appareil détecté sur le réseau",
  single_instance_allowed: "Une seule connexion autorisée pour ce service",
};

type Kind = "select" | "boolean" | "number" | "secret" | "text";

function kindOf(f: FlowField): Kind {
  const sel = f.selector ?? {};
  if (f.type === "select" || "select" in sel) return "select";
  if (f.type === "boolean" || "boolean" in sel) return "boolean";
  if (f.type === "integer" || f.type === "float" || "number" in sel) return "number";
  if (sel.text?.type === "password" || /pass|token|secret|key|pin/i.test(f.name)) return "secret";
  return "text";
}

function optionsOf(f: FlowField): [string, string][] {
  const raw = f.selector?.select?.options ?? f.options;
  if (Array.isArray(raw)) {
    return raw.map((o): [string, string] => {
      if (Array.isArray(o)) return [String(o[0]), String(o[1] ?? o[0])];
      if (o && typeof o === "object") {
        const { value, label } = o as { value: unknown; label?: unknown };
        return [String(value), String(label ?? value)];
      }
      return [String(o), String(o)];
    });
  }
  return raw && typeof raw === "object"
    ? Object.entries(raw as Record<string, unknown>).map(([v, l]) => [v, String(l)])
    : [];
}

/** Substitute HA {placeholder} tokens and render basic markdown links/bold safely. */
function renderHaText(raw: string, placeholders?: Record<string, string> | null): string {
  let s = raw;
  if (placeholders) {
    for (const [k, v] of Object.entries(placeholders)) {
      s = s.split(`{${k}}`).join(String(v ?? ""));
    }
  }
  let idx = 0;
  const escaped = esc(s)
    .split("\n")
    .map((line) => {
      const m = line.match(/^\s*\d+\.\s+(.*)$/);
      if (m) { idx += 1; return `<b>${idx}.</b> ${m[1]}`; }
      if (line.trim() === "") idx = 0;
      return line;
    })
    .join("\n");
  return escaped
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener" class="fl-link">$1 ↗</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\n/g, "<br/>");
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
  private handler = "";
  private domain = "";
  private title = "";
  private tr: Record<string, string> = {};
  private pollTimer: number | null = null;

  constructor(private homeId: string, private onDone: () => void) {
    this.dlg = document.createElement("dialog");
    this.dlg.className = "wz fl-dlg";
    this.dlg.setAttribute("aria-label", "Connecter un équipement");
    this.dlg.addEventListener("click", this.onClick);
    this.dlg.addEventListener("keydown", this.onKey);
    this.dlg.addEventListener("close", () => this.abort());
    document.body.appendChild(this.dlg);
  }

  destroy(): void {
    this.abort();
    this.dlg.remove();
  }

  private t(key: string): string | undefined {
    const v = this.tr[key];
    return typeof v === "string" && v.trim() ? v : undefined;
  }

  private clearPoll(): void {
    if (this.pollTimer != null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async open(handler: string, title: string, domain?: string): Promise<void> {
    this.abort();
    this.handler = handler;
    this.domain = domain || handler;
    this.title = title;
    this.tr = {};
    this.paint(title, '<div class="fl-load"><span class="fl-spin"></span><span>Préparation de l’assistant officiel…</span></div>', "");
    if (!this.dlg.open) this.dlg.showModal();

    const [trData, r] = await Promise.all([
      getJSON<Record<string, string>>(homeApi(this.homeId, `/ha/translations/${encodeURIComponent(handler)}`)),
      send<FlowStep>("POST", homeApi(this.homeId, "/ha/flow/start"), { handler }),
    ]);
    if (trData && typeof trData === "object") this.tr = trData;

    if (!r.ok || !r.data) {
      return this.paint(
        title,
        `<p class="fl-err">${ic("alert", 15)}<span>${esc(r.error ?? "Impossible de démarrer ce module.")}</span></p>`,
        '<button type="button" class="btn" data-fl-close>Fermer</button>',
      );
    }
    this.flowId = r.data.flow_id ?? "";
    this.renderStep(r.data);
  }

  private renderStep(step: FlowStep): void {
    this.clearPoll();
    const sid = step.step_id ?? "user";
    const stepTitle = this.t(`step.${sid}.title`) ?? this.title;
    const rawDesc = this.t(`step.${sid}.description`);
    const descHtml = rawDesc ? `<p class="fl-desc">${renderHaText(rawDesc, step.description_placeholders)}</p>` : "";

    if (step.type === "create_entry") {
      this.flowId = "";
      this.dlg.close();
      this.onDone();
      return;
    }

    if (step.type === "abort") {
      this.flowId = "";
      const txt = (step.reason && (this.t(`abort.${step.reason}`) ?? FALLBACK_REASONS[step.reason])) ?? step.reason ?? "Configuration annulée";
      return this.paint(
        stepTitle,
        `<p class="fl-err">${ic("alert", 15)}<span>${renderHaText(txt, step.description_placeholders)}</span></p>`,
        '<button type="button" class="btn" data-fl-close>Fermer</button>',
      );
    }

    if (step.type === "external") {
      const url = step.url ?? "";
      this.paint(
        stepTitle,
        `${descHtml || '<p class="fl-desc">Ce fabricant utilise une connexion sécurisée externe (OAuth). Autorisez l’accès dans le nouvel onglet, puis revenez ici.</p>'}
         <a class="btn pri fl-ext" href="${esc(url)}" target="_blank" rel="noopener">Se connecter chez ${esc(this.title)} ↗</a>
         <div class="fl-load" style="margin-top:10px"><span class="fl-spin"></span><span>En attente de validation…</span></div>`,
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
      this.schedulePoll();
      return;
    }

    if (step.type === "progress") {
      const pTxt = (step.progress_action && this.t(`progress.${step.progress_action}`)) ?? "Connexion en cours…";
      this.paint(
        stepTitle,
        `${descHtml}<div class="fl-load"><span class="fl-spin"></span><span>${renderHaText(pTxt, step.description_placeholders)}</span></div>`,
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
      this.schedulePoll();
      return;
    }

    if (step.type === "menu") {
      const rawOpts = step.menu_options;
      const entries: [string, string][] = Array.isArray(rawOpts)
        ? rawOpts.map((id) => [id, this.t(`step.${sid}.menu_options.${id}`) ?? id.replace(/_/g, " ")])
        : rawOpts && typeof rawOpts === "object"
        ? Object.entries(rawOpts).map(([id, lbl]) => [id, this.t(`step.${sid}.menu_options.${id}`) ?? String(lbl)])
        : [];
      const listHtml = entries
        .map(([id, lbl]) => `<button type="button" class="fl-menu-item" data-fl-menu="${esc(id)}"><span>${esc(lbl)}</span>${ic("chevR", 15)}</button>`)
        .join("");
      return this.paint(
        stepTitle,
        `${descHtml}<div class="fl-menu">${listHtml}</div>`,
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
    }

    // Standard "form" step
    const errs = step.errors ? Object.entries(step.errors) : [];
    const errHtml = errs.length
      ? `<p class="fl-err">${ic("alert", 15)}<span>${errs.map(([, code]) => esc(this.t(`error.${code}`) ?? FALLBACK_REASONS[code] ?? code.replace(/_/g, " "))).join(" · ")}</span></p>`
      : "";

    const fields = (step.data_schema ?? []).map((f) => this.fieldHtml(sid, f)).join("");
    const body = `${descHtml}${errHtml}<div class="fl-fields">${fields || '<p class="fl-desc">Cliquez sur Valider pour finaliser la connexion.</p>'}</div>`;
    const submitLabel = sid === "2fa" ? "Valider le code 2FA" : "Continuer →";
    this.paint(
      stepTitle,
      body,
      `<button type="button" class="btn" data-fl-close>Annuler</button><button type="button" class="btn pri" data-fl-submit>${submitLabel}</button>`,
    );
    this.dlg.querySelector<HTMLInputElement>("input:not([type=checkbox]), select")?.focus();
  }

  private fieldHtml(sid: string, f: FlowField): string {
    const kind = kindOf(f);
    const def = String(f.default ?? f.description?.suggested_value ?? "");
    const name = esc(f.name);
    const labelTxt = this.t(`step.${sid}.data.${f.name}`) ?? FALLBACK_LABELS[f.name] ?? f.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
    const hintTxt = this.t(`step.${sid}.data_description.${f.name}`);
    const hintHtml = hintTxt ? `<small class="fl-hint">${renderHaText(hintTxt)}</small>` : "";
    const reqMark = f.required ? ' <em class="fl-req">*</em>' : "";

    if (kind === "boolean") {
      return `<label class="fl-chk"><input type="checkbox" data-fl="${name}" data-k="boolean" ${def === "true" ? "checked" : ""} /><span>${esc(labelTxt)}${hintHtml}</span></label>`;
    }
    if (kind === "select") {
      const opts = optionsOf(f)
        .map(([v, l]) => `<option value="${esc(v)}" ${v === def ? "selected" : ""}>${esc(l)}</option>`)
        .join("");
      return `<label class="fl-fld"><span>${esc(labelTxt)}${reqMark}</span><select data-fl="${name}" data-k="select">${opts}</select>${hintHtml}</label>`;
    }
    const type = kind === "secret" ? "password" : kind === "number" ? "number" : "text";
    return `<label class="fl-fld"><span>${esc(labelTxt)}${reqMark}</span><input type="${type}" data-fl="${name}" data-k="${kind}" value="${esc(def)}" autocomplete="off" spellcheck="false" />${hintHtml}</label>`;
  }

  private schedulePoll(): void {
    this.clearPoll();
    if (!this.flowId) return;
    this.pollTimer = window.setTimeout(async () => {
      if (!this.flowId || !this.dlg.open) return;
      const d = await getJSON<FlowStep>(homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`));
      if (d && d.type) this.renderStep(d);
      else this.schedulePoll();
    }, 1800);
  }

  private paint(stepTitle: string, body: string, foot: string): void {
    const icon = `https://brands.home-assistant.io/_/${encodeURIComponent(this.domain)}/icon.png`;
    this.dlg.innerHTML = `
      <div class="fl-head">
        <span class="fl-logo"><img src="${icon}" alt="" onerror="this.style.display='none'" /><span>${esc(this.title.slice(0, 1).toUpperCase())}</span></span>
        <div class="fl-titles">
          <h3>${esc(stepTitle)}</h3>
          <small>${esc(this.title)} · assistant Home Assistant intégré</small>
        </div>
        <button type="button" class="ibtn" data-fl-close aria-label="Fermer">${ic("x", 15)}</button>
      </div>
      <div class="fl-body">${body}</div>
      ${foot ? `<div class="fl-foot">${foot}</div>` : ""}`;
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      const btn = this.dlg.querySelector<HTMLButtonElement>("[data-fl-submit]");
      if (btn && !btn.disabled) {
        e.preventDefault();
        void this.submit(collect(this.dlg), btn);
      }
    }
  };

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-fl-close]")) { this.dlg.close(); return; }
    const menuBtn = t.closest<HTMLButtonElement>("[data-fl-menu]");
    if (menuBtn && this.flowId) {
      menuBtn.disabled = true;
      void this.submit({ next_step_id: menuBtn.dataset.flMenu! }, menuBtn);
      return;
    }
    const subBtn = t.closest<HTMLButtonElement>("[data-fl-submit]");
    if (subBtn && this.flowId) {
      void this.submit(collect(this.dlg), subBtn);
    }
  };

  private async submit(payload: Record<string, unknown>, btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    const prevTxt = btn.textContent;
    btn.textContent = "Connexion…";
    const r = await send<FlowStep>("POST", homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`), payload);
    if (!r.ok || !r.data) {
      btn.disabled = false;
      btn.textContent = prevTxt;
      const body = this.dlg.querySelector(".fl-body");
      if (body) {
        body.querySelector(".fl-err")?.remove();
        body.insertAdjacentHTML("afterbegin", `<p class="fl-err">${ic("alert", 15)}<span>${esc(r.error ?? "Erreur de validation")}</span></p>`);
      }
      return;
    }
    this.renderStep(r.data);
  }

  private abort(): void {
    this.clearPoll();
    if (!this.flowId) return;
    const id = this.flowId;
    this.flowId = "";
    void send("DELETE", homeApi(this.homeId, `/ha/flow/${encodeURIComponent(id)}`));
  }
}
