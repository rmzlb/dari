/* Home Assistant 1:1 native French config flow wizard:
   form, menu (+ descriptions), progress, external OAuth, create_entry success, abort,
   inline field errors, expandable sections, local QR codes (Tuya/Matter), multi-select,
   radio list, password reveal, number units, and official FR selector translations. */
import QRCode from "qrcode";
import { getJSON, homeApi, send } from "./api";
import { esc, ic } from "./ui";

interface SelectorDef {
  text?: { type?: string; multiline?: boolean; suffix?: string } | null;
  select?: { options?: unknown; multiple?: boolean; mode?: string; translation_key?: string } | null;
  number?: { min?: number; max?: number; step?: number; unit_of_measurement?: string; mode?: string } | null;
  boolean?: Record<string, unknown> | null;
  qr_code?: { data?: string; scale?: number; error_correction_level?: string } | null;
  constant?: { value?: unknown; label?: string } | null;
  country?: Record<string, unknown> | null;
  language?: Record<string, unknown> | null;
}

interface FlowField {
  name: string;
  type?: string;
  required?: boolean;
  optional?: boolean;
  default?: unknown;
  options?: unknown;
  schema?: FlowField[];
  expanded?: boolean;
  selector?: SelectorDef;
  description?: { suggested_value?: unknown };
  valueMin?: number;
  valueMax?: number;
}

interface FlowStep {
  type: string;
  flow_id?: string;
  step_id?: string;
  handler?: string;
  title?: string;
  last_step?: boolean | null;
  data_schema?: FlowField[];
  errors?: Record<string, string> | null;
  description_placeholders?: Record<string, string> | null;
  reason?: string;
  url?: string;
  progress_action?: string;
  menu_options?: string[] | Record<string, string>;
}

const FALLBACK_LABELS: Record<string, string> = {
  username: "Identifiant (email)", password: "Mot de passe", email: "Email", host: "Adresse IP ou hôte",
  port: "Port", pin: "Code PIN", code: "Code", otp_code: "Code de vérification (2FA)",
  accept_agreements: "J’accepte les conditions d’utilisation",
  auto_power_on: "Allumer automatiquement l’appareil lors d’un réglage",
  enable_daily_energy_sensor: "Suivre la consommation électrique quotidienne (kWh)",
  force_enable_nanoe: "Forcer l’interrupteur Nanoe sur tous les splits",
  use_panasonic_preset_names: "Noms Panasonic (Silencieux / Puissant au lieu d’Éco / Boost)",
  device_fetch_interval: "Rafraîchissement état des clims (secondes)",
  energy_fetch_interval: "Rafraîchissement consommation (secondes)",
  api_key: "Clé API", token: "Jeton",
  name: "Nom", region: "Région", country: "Pays", hub: "Passerelle",
  client_id: "ID client", client_secret: "Secret client", project_id: "ID du projet Cloud",
  user_code: "Code utilisateur",
};

const PANASONIC_ADV_FIELDS = new Set([
  "force_enable_nanoe", "use_panasonic_preset_names", "auto_power_on",
  "device_fetch_interval", "energy_fetch_interval",
]);

const FALLBACK_REASONS: Record<string, string> = {
  invalid_auth: "Identifiants refusés", cannot_connect: "Connexion impossible",
  unknown: "Erreur inattendue", invalid_host: "Adresse IP ou hôte invalide",
  timeout_connect: "Délai de connexion dépassé", already_configured: "Déjà connecté sur cette maison",
  already_in_progress: "Configuration déjà en cours", no_devices_found: "Aucun appareil détecté sur le réseau",
  single_instance_allowed: "Une seule connexion autorisée pour ce service",
  missing_credentials: "Identifiants d’application requis",
};

type Kind = "qr" | "expandable" | "constant" | "multiselect" | "radiolist" | "select" | "boolean" | "number" | "textarea" | "secret" | "text";

function kindOf(f: FlowField): Kind {
  if (f.type === "expandable" && Array.isArray(f.schema)) return "expandable";
  const sel = f.selector ?? {};
  if ("qr_code" in sel) return "qr";
  if ("constant" in sel || f.type === "constant") return "constant";
  if (f.type === "multi_select" || sel.select?.multiple) return "multiselect";
  if (sel.select?.mode === "list") return "radiolist";
  if (f.type === "select" || "select" in sel) return "select";
  if (f.type === "boolean" || "boolean" in sel) return "boolean";
  if (f.type === "integer" || f.type === "float" || "number" in sel) return "number";
  if (sel.text?.multiline) return "textarea";
  if (sel.text?.type === "password" || /pass|token|secret|api_key|pin/i.test(f.name)) return "secret";
  return "text";
}

function rawOptionsOf(f: FlowField): [string, string][] {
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

/** Substitute HA {placeholder} tokens and render markdown lists, links, bold, italic, code safely. */
function renderHaText(raw: string, placeholders?: Record<string, string> | null): string {
  let s = raw;
  if (placeholders) {
    for (const [k, v] of Object.entries(placeholders)) {
      s = s.split(`{${k}}`).join(String(v ?? ""));
    }
  }
  let idx = 0;
  const lines = esc(s)
    .split("\n")
    .map((line) => {
      const m = line.match(/^\s*\d+\.\s+(.*)$/);
      if (m) { idx += 1; return `<span class="fl-li"><b>${idx}.</b> ${m[1]}</span>`; }
      const b = line.match(/^\s*[-*]\s+(.*)$/);
      if (b) { idx = 0; return `<span class="fl-li">• ${b[1]}</span>`; }
      if (line.trim() === "") idx = 0;
      return line;
    });
  return lines
    .join("\n")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener" class="fl-link">$1 ↗</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, '<code class="fl-code">$1</code>')
    .replace(/\n/g, "<br/>");
}

function collect(box: HTMLElement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Standard inputs, selects, textareas
  box.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-fl]").forEach((el) => {
    const k = el.dataset.fl!, kind = el.dataset.k;
    if (kind === "boolean") out[k] = (el as HTMLInputElement).checked;
    else if (kind === "constant") out[k] = el.value === "true" ? true : el.value === "false" ? false : el.value;
    else if (kind === "radiolist") {
      if ((el as HTMLInputElement).checked) out[k] = el.value;
    } else if (kind === "multiselect") {
      const arr = (out[k] as string[] | undefined) ?? [];
      if ((el as HTMLInputElement).checked) arr.push(el.value);
      out[k] = arr;
    } else if (el.value !== "") {
      out[k] = kind === "number" ? Number(el.value) : el.value;
    }
  });
  return out;
}

export class HaFlow {
  private dlg: HTMLDialogElement;
  private flowId = "";
  private handler = "";
  private domain = "";
  private title = "";
  private tr: Record<string, unknown> = {};
  private pollTimer: number | null = null;
  private stepNum = 0;
  private renderedSig = "";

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
    this.stepNum = 0;
    this.renderedSig = "";
    this.paint(title, '<div class="fl-load"><span class="fl-spin"></span><span>Préparation de l’assistant Home Assistant…</span></div>', "");
    if (!this.dlg.open) this.dlg.showModal();

    const [trData, r] = await Promise.all([
      getJSON<Record<string, unknown>>(homeApi(this.homeId, `/ha/translations/${encodeURIComponent(handler)}`)),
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
    this.renderedSig = `${step.type}|${step.step_id ?? ""}|${step.url ?? ""}|${step.progress_action ?? ""}`;
    const sid = step.step_id ?? "user";
    const stepTitle =
      (this.handler === "panasonic_cc" && sid === "otp" ? "Vérification 2FA Panasonic" : undefined)
      ?? (this.handler === "panasonic_cc" && sid === "agreements" ? "Conditions Panasonic Comfort Cloud" : undefined)
      ?? this.t(`step.${sid}.title`)
      ?? this.title;
    const rawDesc =
      (this.handler === "panasonic_cc" && sid === "user"
        ? "Connectez votre compte **Panasonic Comfort Cloud** (recommandé : un 2e compte dédié auquel vous partagez vos clims dans l’app Panasonic pour ne pas déconnecter votre téléphone)."
        : this.handler === "panasonic_cc" && sid === "otp"
        ? "Saisissez le code à usage unique affiché dans votre application d’authentification (2FA)."
        : undefined)
      ?? this.t(`step.${sid}.description`);
    const descHtml = rawDesc ? `<div class="fl-desc">${renderHaText(rawDesc, step.description_placeholders)}</div>` : "";

    if (step.type === "create_entry") {
      this.flowId = "";
      this.onDone();
      const createdTitle = step.title || this.title;
      return this.paint(
        "Connexion réussie",
        `<div class="fl-ok-box">
          <span class="fl-ok-ico">${ic("check", 22)}</span>
          <div>
            <b>${esc(createdTitle)}</b>
            <p>Intégration ajoutée au moteur Home Assistant et isolée sur cette maison. Vos équipements apparaissent maintenant dans Domotique.</p>
          </div>
        </div>`,
        '<button type="button" class="btn pri" data-fl-close>Terminer</button>',
      );
    }

    if (step.type === "abort" && step.reason === "missing_credentials") {
      this.flowId = "";
      return this.renderAppCredentialsStep();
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

    if (step.type === "external_done" || step.type === "progress_done") {
      this.paint(
        stepTitle,
        '<div class="fl-load"><span class="fl-spin"></span><span>Finalisation de la connexion…</span></div>',
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
      if (this.flowId) {
        void send<FlowStep>("POST", homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`), {}).then((r) => {
          if (r.ok && r.data) this.renderStep(r.data);
        });
      }
      return;
    }

    if (step.type === "external") {
      const url = step.url ?? "";
      const origin = location.origin;
      this.paint(
        stepTitle,
        `${descHtml || '<p class="fl-desc">Ce fabricant utilise une authentification OAuth sécurisée. Autorisez l’accès dans le nouvel onglet : Dari détectera automatiquement la validation.</p>'}
         <a class="btn pri fl-ext" href="${esc(url)}" target="_blank" rel="noopener">Ouvrir la connexion ${esc(this.title)} ↗</a>
         <p class="fl-hint" style="margin-top:6px">Sur la page <b>my.home-assistant.io</b> juste après l’accord, vérifiez que l’URL de votre instance est bien <code class="fl-code">${esc(origin)}</code> (icône crayon ✎) puis cliquez sur <b>Ouvrir le lien</b>.</p>
         <div class="fl-load" style="margin-top:4px"><span class="fl-spin"></span><span>En attente du retour OAuth…</span></div>
         <details class="fl-exp" style="margin-top:6px">
           <summary>Redirection bloquée ? Coller l’URL de retour ici</summary>
           <div class="fl-fields">
             <label class="fl-fld"><span>Copiez l’URL de la page Google / my.home-assistant.io (contenant <code>?code=...</code>)</span>
               <input type="text" data-fl-cb-url placeholder="https://my.home-assistant.io/redirect/oauth?code=..." autocomplete="off" spellcheck="false" />
             </label>
             <button type="button" class="btn sm pri" data-fl-cb-send>Valider le retour OAuth</button>
             <span class="fl-hint" data-fl-cb-msg></span>
           </div>
         </details>`,
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
      this.schedulePoll();
      return;
    }

    if (step.type === "progress" || step.type === "show_progress") {
      const pTxt = (step.progress_action && this.t(`progress.${step.progress_action}`)) ?? "Opération en cours…";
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
        .map(([id, lbl]) => {
          const sub = this.t(`step.${sid}.menu_option_descriptions.${id}`);
          return `<button type="button" class="fl-menu-item" data-fl-menu="${esc(id)}">
            <span class="fl-menu-txt"><b>${esc(lbl)}</b>${sub ? `<small>${renderHaText(sub, step.description_placeholders)}</small>` : ""}</span>
            ${ic("chevR", 15)}
          </button>`;
        })
        .join("");
      return this.paint(
        stepTitle,
        `${descHtml}<div class="fl-menu">${listHtml}</div>`,
        '<button type="button" class="btn" data-fl-close>Annuler</button>',
      );
    }

    // Standard "form" step (1:1 Home Assistant parity)
    this.stepNum += 1;
    const errsMap = step.errors ?? {};
    const fieldNames = new Set<string>();
    const collectNames = (list: FlowField[]) => {
      for (const f of list) {
        fieldNames.add(f.name);
        if (f.schema) collectNames(f.schema);
      }
    };
    collectNames(step.data_schema ?? []);

    // Top banner errors: "base" or any error not bound to a visible field
    const topErrs = Object.entries(errsMap)
      .filter(([k]) => k === "base" || !fieldNames.has(k))
      .map(([, code]) => this.t(`error.${code}`) ?? FALLBACK_REASONS[code] ?? code.replace(/_/g, " "));
    const errHtml = topErrs.length
      ? `<p class="fl-err">${ic("alert", 15)}<span>${topErrs.map((m) => renderHaText(m, step.description_placeholders)).join(" · ")}</span></p>`
      : "";

    const schema = step.data_schema ?? [];
    let fields = "";
    if (this.handler === "panasonic_cc" && sid === "user") {
      const mainFields = schema.filter((f) => !PANASONIC_ADV_FIELDS.has(f.name));
      const advFields = schema.filter((f) => PANASONIC_ADV_FIELDS.has(f.name));
      fields = mainFields.map((f) => this.fieldHtml(sid, f, errsMap, step.description_placeholders)).join("");
      if (advFields.length) {
        fields += `<details class="fl-exp"><summary>Options avancées (Nanoe, intervalles…)</summary><div class="fl-fields">${advFields.map((f) => this.fieldHtml(sid, f, errsMap, step.description_placeholders)).join("")}</div></details>`;
      }
    } else {
      fields = schema.map((f) => this.fieldHtml(sid, f, errsMap, step.description_placeholders)).join("");
    }
    const emptyHint = !fields && !descHtml
      ? `<p class="fl-desc">${step.last_step === false ? "Cliquez sur Suivant pour continuer." : "Cliquez sur Valider pour finaliser la connexion."}</p>`
      : "";

    const body = `${errHtml}${descHtml}${fields ? `<div class="fl-fields">${fields}</div>` : emptyHint}`;
    const submitLabel =
      this.t(`step.${sid}.submit`)
      ?? (sid === "2fa" || sid === "otp" ? "Valider le code 2FA" : step.last_step === false ? "Suivant →" : "Valider");

    this.paint(
      stepTitle,
      body,
      `<button type="button" class="btn" data-fl-close>Annuler</button><button type="button" class="btn pri" data-fl-submit>${esc(submitLabel)}</button>`,
    );

    // Render any client-side QR codes (e.g. Tuya / Matter) with zero external leaks
    this.dlg.querySelectorAll<HTMLElement>("[data-qr-data]").forEach((el) => {
      const qrData = el.dataset.qrData;
      if (!qrData) return;
      void QRCode.toString(qrData, { type: "svg", margin: 1, width: 184, color: { dark: "#121211", light: "#ffffff" } })
        .then((svg) => { el.innerHTML = svg; })
        .catch(() => { el.textContent = qrData; });
    });

    this.dlg.querySelector<HTMLInputElement>("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea")?.focus();
  }

  private translateOption(f: FlowField, val: string, fallback: string): string {
    const tk = f.selector?.select?.translation_key;
    if (tk) {
      const tr = this.t(`selector.${tk}.options.${val}`);
      if (tr) return tr;
    }
    return fallback;
  }

  private fieldHtml(
    sid: string,
    f: FlowField,
    errsMap: Record<string, string>,
    placeholders?: Record<string, string> | null,
  ): string {
    const kind = kindOf(f);
    const name = esc(f.name);
    const rawDef = f.default ?? f.description?.suggested_value;
    const def = rawDef == null ? "" : String(rawDef);
    const labelTxt =
      (this.handler === "panasonic_cc" && FALLBACK_LABELS[f.name] ? FALLBACK_LABELS[f.name] : undefined)
      ?? this.t(`step.${sid}.data.${f.name}`)
      ?? this.t(`step.${sid}.sections.${f.name}.name`)
      ?? FALLBACK_LABELS[f.name]
      ?? f.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
    const hintTxt = this.t(`step.${sid}.data_description.${f.name}`);
    const hintHtml = hintTxt ? `<small class="fl-hint">${renderHaText(hintTxt, placeholders)}</small>` : "";
    const reqMark = f.required ? ' <em class="fl-req">*</em>' : "";
    const errCode = errsMap[f.name];
    const errMsg = errCode ? (this.t(`error.${errCode}`) ?? FALLBACK_REASONS[errCode] ?? errCode.replace(/_/g, " ")) : "";
    const errCls = errMsg ? " is-err" : "";
    const fieldErr = errMsg ? `<small class="fl-ferr">${esc(errMsg)}</small>` : "";

    if (kind === "expandable") {
      const inner = (f.schema ?? []).map((sf) => this.fieldHtml(sid, sf, errsMap, placeholders)).join("");
      const secDesc = this.t(`step.${sid}.sections.${f.name}.description`);
      return `<details class="fl-exp"${f.expanded ? " open" : ""}>
        <summary>${esc(labelTxt)}</summary>
        ${secDesc ? `<small class="fl-hint">${renderHaText(secDesc, placeholders)}</small>` : ""}
        <div class="fl-fields">${inner}</div>
      </details>`;
    }

    if (kind === "qr") {
      const data = f.selector?.qr_code?.data ?? def;
      return `<div class="fl-qr-wrap">
        <div class="fl-qr" data-qr-data="${esc(data)}">Génération du QR code…</div>
        ${hintHtml}
      </div>`;
    }

    if (kind === "constant") {
      const val = String(f.selector?.constant?.value ?? def);
      return `<input type="hidden" data-fl="${name}" data-k="constant" value="${esc(val)}" />`;
    }

    if (kind === "boolean") {
      const checked = rawDef === true || def === "true";
      return `<label class="fl-chk${errCls}"><input type="checkbox" data-fl="${name}" data-k="boolean" ${checked ? "checked" : ""} /><span><b>${esc(labelTxt)}</b>${hintHtml}${fieldErr}</span></label>`;
    }

    if (kind === "multiselect") {
      const selected = new Set(Array.isArray(rawDef) ? rawDef.map(String) : []);
      const items = rawOptionsOf(f)
        .map(([v, l]) => `<label class="fl-chk"><input type="checkbox" data-fl="${name}" data-k="multiselect" value="${esc(v)}" ${selected.has(v) ? "checked" : ""} /><span>${esc(this.translateOption(f, v, l))}</span></label>`)
        .join("");
      return `<div class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span><div class="fl-multi">${items}</div>${hintHtml}${fieldErr}</div>`;
    }

    if (kind === "radiolist") {
      const items = rawOptionsOf(f)
        .map(([v, l], i) => `<label class="fl-radio"><input type="radio" name="flr_${name}" data-fl="${name}" data-k="radiolist" value="${esc(v)}" ${v === def || (!def && i === 0) ? "checked" : ""} /><span>${esc(this.translateOption(f, v, l))}</span></label>`)
        .join("");
      return `<div class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span><div class="fl-radios">${items}</div>${hintHtml}${fieldErr}</div>`;
    }

    if (kind === "select") {
      const opts = rawOptionsOf(f)
        .map(([v, l]) => `<option value="${esc(v)}" ${v === def ? "selected" : ""}>${esc(this.translateOption(f, v, l))}</option>`)
        .join("");
      return `<label class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span><select data-fl="${name}" data-k="select">${opts}</select>${hintHtml}${fieldErr}</label>`;
    }

    if (kind === "textarea") {
      return `<label class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span><textarea rows="4" data-fl="${name}" data-k="text" autocomplete="off" spellcheck="false">${esc(def)}</textarea>${hintHtml}${fieldErr}</label>`;
    }

    if (kind === "secret") {
      return `<label class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span>
        <span class="fl-pw-wrap">
          <input type="password" data-fl="${name}" data-k="secret" value="${esc(def)}" autocomplete="off" spellcheck="false" />
          <button type="button" class="fl-eye" data-fl-eye aria-label="Afficher ou masquer">👁</button>
        </span>
        ${hintHtml}${fieldErr}</label>`;
    }

    if (kind === "number") {
      const n = f.selector?.number;
      const minA = (n?.min ?? f.valueMin) != null ? ` min="${n?.min ?? f.valueMin}"` : "";
      const maxA = (n?.max ?? f.valueMax) != null ? ` max="${n?.max ?? f.valueMax}"` : "";
      const stepA = n?.step != null ? ` step="${n.step}"` : f.type === "float" ? ' step="any"' : "";
      const unit = n?.unit_of_measurement ? `<span class="fl-unit">${esc(n.unit_of_measurement)}</span>` : "";
      return `<label class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span>
        <span class="fl-num-wrap"><input type="number" data-fl="${name}" data-k="number" value="${esc(def)}"${minA}${maxA}${stepA} />${unit}</span>
        ${hintHtml}${fieldErr}</label>`;
    }

    const smartDef = def || (f.selector?.country ? "FR" : f.selector?.language ? "fr" : "");
    return `<label class="fl-fld${errCls}"><span>${esc(labelTxt)}${reqMark}</span><input type="text" data-fl="${name}" data-k="text" value="${esc(smartDef)}" autocomplete="off" spellcheck="false" />${hintHtml}${fieldErr}</label>`;
  }


  private renderAppCredentialsStep(errMsg?: string): void {
    const rawDesc = this.t("app_cred.description")
      ?? `Saisissez les identifiants OAuth de votre application ${this.title} (ID client et secret client).`;
    const ph = (this.tr.__app_cred_placeholders as Record<string, string> | undefined) ?? null;
    const errHtml = errMsg ? `<p class="fl-err">${ic("alert", 15)}<span>${esc(errMsg)}</span></p>` : "";
    const body = `${errHtml}
      <div class="fl-desc">${renderHaText(rawDesc, ph)}</div>
      <div class="fl-fields">
        <label class="fl-fld"><span>Nom</span><input type="text" data-cred="name" value="${esc(this.title)}" autocomplete="off" /></label>
        <label class="fl-fld"><span>ID client OAuth <em class="fl-req">*</em></span><input type="text" data-cred="client_id" placeholder="ex. 123456789-xxxx.apps.googleusercontent.com" autocomplete="off" spellcheck="false" /></label>
        <label class="fl-fld"><span>Secret client OAuth <em class="fl-req">*</em></span>
          <span class="fl-pw-wrap">
            <input type="password" data-cred="client_secret" placeholder="ex. GOCSPX-..." autocomplete="off" spellcheck="false" />
            <button type="button" class="fl-eye" data-fl-eye aria-label="Afficher ou masquer">👁</button>
          </span>
        </label>
      </div>`;
    this.paint(
      "Ajouter des identifiants d’application",
      body,
      `<button type="button" class="btn" data-fl-close>Annuler</button><button type="button" class="btn pri" data-fl-cred-submit>Enregistrer et continuer →</button>`,
    );
    this.dlg.querySelector<HTMLInputElement>('[data-cred="client_id"]')?.focus();
  }

  private async submitAppCredentials(btn: HTMLButtonElement): Promise<void> {
    const name = this.dlg.querySelector<HTMLInputElement>('[data-cred="name"]')?.value.trim() || this.title;
    const client_id = this.dlg.querySelector<HTMLInputElement>('[data-cred="client_id"]')?.value.trim() || "";
    const client_secret = this.dlg.querySelector<HTMLInputElement>('[data-cred="client_secret"]')?.value.trim() || "";
    if (!client_id || !client_secret) {
      return this.renderAppCredentialsStep("L’ID client OAuth et le secret client OAuth sont obligatoires.");
    }
    btn.disabled = true;
    btn.textContent = "Enregistrement…";
    const r = await send<{ ok?: boolean }>("POST", homeApi(this.homeId, "/ha/credentials"), {
      domain: this.handler,
      name,
      client_id,
      client_secret,
    });
    if (!r.ok) {
      return this.renderAppCredentialsStep(r.error ?? "Impossible d’enregistrer les identifiants.");
    }
    // Seamlessly restart the config flow so HA advances straight to OAuth login!
    btn.textContent = "Suite de la connexion…";
    const start = await send<FlowStep>("POST", homeApi(this.homeId, "/ha/flow/start"), { handler: this.handler });
    if (!start.ok || !start.data) {
      return this.renderAppCredentialsStep(start.error ?? "Identifiants enregistrés mais impossible de relancer le flux.");
    }
    this.flowId = start.data.flow_id ?? "";
    this.renderStep(start.data);
  }


  private async submitManualCallback(btn: HTMLButtonElement): Promise<void> {
    const inp = this.dlg.querySelector<HTMLInputElement>("[data-fl-cb-url]");
    const msg = this.dlg.querySelector<HTMLElement>("[data-fl-cb-msg]");
    const raw = inp?.value.trim() || "";
    let qs = "";
    try {
      const u = new URL(raw);
      qs = u.search.replace(/^\?/, "");
    } catch {
      qs = raw.replace(/^\?/, "");
    }
    if (!qs.includes("state=") || (!qs.includes("code=") && !qs.includes("error="))) {
      if (msg) msg.textContent = "URL incomplète : elle doit contenir code=... et state=...";
      return;
    }
    btn.disabled = true;
    if (msg) msg.textContent = "Transmission à Home Assistant…";
    const r = await fetch(`/auth/external/callback?${qs}`);
    btn.disabled = false;
    if (!r.ok) {
      if (msg) msg.textContent = `Erreur HTTP ${r.status}`;
      return;
    }
    if (msg) msg.textContent = "Code transmis ✓ — finalisation…";
    if (this.flowId) {
      const d = await getJSON<FlowStep>(homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`));
      if (d && d.type) this.renderStep(d);
    }
  }

  private schedulePoll(): void {
    this.clearPoll();
    if (!this.flowId) return;
    this.pollTimer = window.setTimeout(async () => {
      if (!this.flowId || !this.dlg.open) return;
      const d = await getJSON<FlowStep>(homeApi(this.homeId, `/ha/flow/${encodeURIComponent(this.flowId)}`));
      if (d && d.type) {
        const sig = `${d.type}|${d.step_id ?? ""}|${d.url ?? ""}|${d.progress_action ?? ""}`;
        if ((d.type === "external" || d.type === "progress" || d.type === "show_progress") && sig === this.renderedSig) {
          this.schedulePoll();
          return;
        }
        this.renderStep(d);
      } else {
        this.schedulePoll();
      }
    }, 1800);
  }

  private paint(stepTitle: string, body: string, foot: string): void {
    const icon = `https://brands.home-assistant.io/_/${encodeURIComponent(this.domain)}/icon.png`;
    this.dlg.innerHTML = `
      <div class="fl-head">
        <span class="fl-logo">
          <img src="${icon}" alt="" onload="if(this.nextElementSibling)this.nextElementSibling.style.display='none'" onerror="this.style.display='none'" />
          <span>${esc(this.title.slice(0, 1).toUpperCase())}</span>
        </span>
        <div class="fl-titles">
          <h3>${esc(stepTitle)}</h3>
          <small>${esc(this.title)} · assistant Home Assistant</small>
        </div>
        <button type="button" class="ibtn" data-fl-close aria-label="Fermer">${ic("x", 15)}</button>
      </div>
      <div class="fl-body">${body}</div>
      ${foot ? `<div class="fl-foot">${foot}</div>` : ""}`;
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      const credBtn = this.dlg.querySelector<HTMLButtonElement>("[data-fl-cred-submit]");
      if (credBtn && !credBtn.disabled) { e.preventDefault(); void this.submitAppCredentials(credBtn); return; }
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
    const eye = t.closest<HTMLButtonElement>("[data-fl-eye]");
    if (eye) {
      const inp = eye.previousElementSibling as HTMLInputElement | null;
      if (inp) {
        const show = inp.type === "password";
        inp.type = show ? "text" : "password";
        eye.classList.toggle("on", show);
      }
      return;
    }
    const menuBtn = t.closest<HTMLButtonElement>("[data-fl-menu]");
    if (menuBtn && this.flowId) {
      menuBtn.disabled = true;
      void this.submit({ next_step_id: menuBtn.dataset.flMenu! }, menuBtn);
      return;
    }
    const cbBtn = t.closest<HTMLButtonElement>("[data-fl-cb-send]");
    if (cbBtn) {
      void this.submitManualCallback(cbBtn);
      return;
    }
    const credBtn = t.closest<HTMLButtonElement>("[data-fl-cred-submit]");
    if (credBtn) {
      void this.submitAppCredentials(credBtn);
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
    btn.textContent = "En cours…";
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
