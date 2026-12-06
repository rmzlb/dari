/* Cameras page: live streams first (local go2rtc relay and Home Assistant cameras), setup tucked below. */
import { homeApi, send } from "./api";
import { HaFlow } from "./ha-flow";
import { pinButton, placementOf, PlaceTwin } from "./place";
import { activeHa, activeHome, canManage, canManagePrimary, isPrimary, loadCameras, loadHa, S, type Page, type Topic } from "./store";
import type { CameraPublic, HaEntity, LanScanResponse } from "./types";
import { esc, ic, say, val } from "./ui";

type Mode = "mp4" | "mjpeg" | "snap";
const CAM_DRIVERS: [handler: string, name: string, local: boolean][] = [["blink", "Blink", false], ["reolink", "Reolink", true], ["tplink", "Tapo", true]];

export class CamerasPage implements Page {
  private root!: HTMLElement;
  private modes: Record<string, Mode> = {};
  private timers: number[] = [];
  private scan: LanScanResponse | null = null;
  private drawn = "";
  private flow!: HaFlow;
  private pt: PlaceTwin | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    const admin = isPrimary() && canManagePrimary();
    root.innerHTML = `
      <section class="ca">
        <div class="en-top">
          <div class="en-hero"><div class="cap" data-b="hcap">Caméras</div><div class="hero" data-b="hero"><span class="na">—</span></div></div>
          <div class="en-twin" data-b="twin"></div>
          <div class="en-gaps" data-b="side"></div>
        </div>
        <div class="cams" data-b="grid"></div>
        ${admin ? `<details class="zone ca-setup">
          <summary><span class="cap">${ic("plus", 14)} Ajouter un flux local</span>${ic("chevD", 15)}</summary>
          <div class="form">
            <label>Nom<input data-f="name" placeholder="Entrée" /></label>
            <label>Zone<input data-f="loc" value="Extérieur" /></label>
            <label>Protocole<select data-f="kind"><option value="rtsp">RTSP</option><option value="tapo">Tapo</option><option value="onvif">ONVIF</option><option value="mjpeg">HTTP / MJPEG</option></select></label>
            <label class="wide">URL locale<input data-f="url" placeholder="rtsp://compte:mdp@192.168.1.42:554/stream1" autocomplete="off" spellcheck="false" /></label>
            <div class="acts"><button type="button" class="btn pri" data-act="add">Connecter</button><button type="button" class="btn" data-act="scan">${ic("search", 14)} Scanner le LAN</button><span class="msg" data-b="msg"></span></div>
          </div>
          <div data-b="scan"></div>
        </details>` : ""}
      </section>`;
    root.addEventListener("click", this.onClick);
    this.pt = new PlaceTwin(root.querySelector<HTMLElement>('[data-b="twin"]')!, "camera");
    this.flow = new HaFlow(S.homeId, () => loadHa());
    this.timers.push(window.setInterval(() => this.refreshSnapshots(), 10_000));
    if (!isPrimary()) this.timers.push(window.setInterval(() => loadHa(), 60_000));
    this.render();
  }

  update(t: Topic): void {
    if (t === "cameras" || t === "ha" || t === "snap" || t === "placements" || t === "homes") this.render();
    if (t === "homes" || t === "home") this.pt?.refresh();
  }

  unmount(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.flow.destroy();
    this.pt?.destroy();
    this.pt = null;
    this.root.removeEventListener("click", this.onClick);
    this.root.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); });
  }

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  private local(): CameraPublic[] {
    return isPrimary() ? S.cameras?.cameras ?? [] : [];
  }

  private haCams(): HaEntity[] {
    const ha = activeHa();
    return ha?.configured && ha.reachable ? ha.cameras : [];
  }

  private render(): void {
    const local = this.local(), ha = this.haCams(), relay = S.cameras?.go2rtc_online ?? S.snap?.sources.go2rtc_online ?? false;
    const total = local.length + ha.length;
    this.set("hcap", isPrimary() ? `Caméras · relais local ${relay ? "actif" : '<span class="alr">arrêté</span>'}` : "Caméras · Home Assistant");
    this.set("hero", `${total}<span class="u">flux</span>`);
    const hub = activeHa(), ctrl = canManage();
    const add = `<div class="zone ca-add"><span class="cap">${ic("plus", 13)} Ajouter via Home Assistant</span><span class="acts">${CAM_DRIVERS.map(([h, n, lan]) => `<button type="button" class="btn sm" data-flow="${h}|${n}">${n}<span class="tag">${lan ? "local" : "cloud"}</span></button>`).join("")}</span>${isPrimary() ? "" : `<span class="s">Les caméras locales doivent être joignables par le hub : depuis ${esc(activeHome()?.name ?? "cette maison")}, préférez une intégration cloud.</span>`}</div>`;
    this.set("side", !ctrl ? "" : !hub?.configured ? `<a class="cta" href="#settings/maison">${ic("plug", 15)}<span>Connecter Home Assistant</span></a>` : hub.reachable ? add : "");
    this.pt?.setItems([...local.map((c) => ({ key: c.id, label: c.name, tone: c.enabled ? "on" as const : "off" as const })), ...ha.map((c) => ({ key: c.entity_id, label: c.name, tone: "on" as const }))]);
    this.syncPins();
    /* Re-render the grid only when the set of streams changes, so playing videos are not restarted. */
    const key = JSON.stringify([local.map((c) => [c.id, this.modes[c.id] ?? "mp4"]), ha.map((c) => c.entity_id), canManagePrimary(), canManage()]);
    if (key === this.drawn) return;
    this.drawn = key;
    const t = Date.now(), del = canManagePrimary();
    const cards = [
      ...local.map((c) => {
        const mode = this.modes[c.id] ?? "mp4";
        const media = mode === "mp4"
          ? `<video autoplay muted playsinline controls poster="${esc(c.snapshot_url)}?t=${t}" src="${esc(c.stream_mp4)}"></video>`
          : `<img alt="${esc(c.name)}" data-snap="${mode === "snap" ? esc(c.snapshot_url) : ""}" src="${esc(mode === "mjpeg" ? c.stream_mjpeg : `${c.snapshot_url}?t=${t}`)}" />`;
        return `<figure class="cam">
          <div class="cam-v">${media}</div>
          <figcaption><span><b>${esc(c.name)}</b><small>${esc(c.location)}${c.local_direct ? " · local" : ""}</small></span>${pinButton("camera", c.id, c.name)}
            <span class="seg sm">${(["mp4", "mjpeg", "snap"] as Mode[]).map((m) => `<button type="button" data-mode="${esc(c.id)}:${m}" aria-pressed="${m === mode}">${m === "snap" ? "Photo" : m.toUpperCase()}</button>`).join("")}</span>
            ${del ? `<button type="button" class="ibtn" data-del="${esc(c.id)}" aria-label="Supprimer ${esc(c.name)}">${ic("x", 14)}</button>` : ""}
          </figcaption>
        </figure>`;
      }),
      ...ha.map((c) => {
        const url = homeApi(S.homeId, `/ha/camera/${encodeURIComponent(c.entity_id)}`);
        return `<figure class="cam">
          <div class="cam-v"><img alt="${esc(c.name)}" data-snap="${esc(url)}" src="${esc(url)}?t=${t}" /></div>
          <figcaption><span><b>${esc(c.name)}</b><small>Home Assistant · photo / 10 s</small></span>${pinButton("camera", c.entity_id, c.name)}</figcaption>
        </figure>`;
      }),
    ];
    this.set("grid", cards.length ? cards.join("") : `<div class="zone empty-big">${ic("cam", 20)}<span>Aucune caméra</span></div>`);
  }

  /** Pin state follows placements without re-rendering the streams. */
  private syncPins(): void {
    this.root.querySelectorAll<HTMLElement>(".cams [data-place]").forEach((b) => b.classList.toggle("on", placementOf("camera", b.dataset.place!)?.x != null));
  }

  private refreshSnapshots(): void {
    const t = Date.now();
    this.root.querySelectorAll<HTMLImageElement>("img[data-snap]").forEach((img) => {
      if (img.dataset.snap) img.src = `${img.dataset.snap}?t=${t}`;
    });
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const fl = t.closest<HTMLElement>("[data-flow]");
    if (fl) {
      const [handler, name] = fl.dataset.flow!.split("|");
      return void this.flow.open(handler, name);
    }
    const m = t.closest<HTMLElement>("[data-mode]");
    if (m) {
      const [id, mode] = m.dataset.mode!.split(":");
      this.modes[id] = mode as Mode;
      return this.render();
    }
    const d = t.closest<HTMLButtonElement>("[data-del]");
    if (d) {
      d.disabled = true;
      const r = await send("DELETE", `/api/cameras/${encodeURIComponent(d.dataset.del!)}`);
      d.disabled = false;
      if (r.ok) return loadCameras();
      return say(this.root.querySelector('[data-b="msg"]'), r.error ?? "Échec", "err");
    }
    const fill = t.closest<HTMLElement>("[data-fill]");
    if (fill) {
      const f = this.scan?.findings[Number(fill.dataset.fill)];
      if (!f) return;
      const set = (k: string, v: string) => { const el = this.root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-f="${k}"]`); if (el) el.value = v; };
      set("name", f.name);
      if (["rtsp", "tapo", "onvif", "mjpeg"].includes(f.suggested_kind)) set("kind", f.suggested_kind);
      set("url", f.suggested_url);
      this.root.querySelector<HTMLInputElement>('[data-f="url"]')?.focus();
      return;
    }
    const act = t.closest<HTMLButtonElement>("[data-act]")?.dataset.act;
    if (act === "add") return this.add();
    if (act === "scan") return this.runScan(t.closest<HTMLButtonElement>("[data-act]")!);
  };

  private async add(): Promise<void> {
    const msg = this.root.querySelector('[data-b="msg"]');
    const name = val(this.root, '[data-f="name"]'), source_url = val(this.root, '[data-f="url"]');
    if (!name || !source_url) return say(msg, "Nom et URL requis", "err");
    say(msg, "Connexion…");
    const r = await send("POST", "/api/cameras", { name, location: val(this.root, '[data-f="loc"]') || "Extérieur", kind: val(this.root, '[data-f="kind"]'), source_url });
    if (!r.ok) return say(msg, r.error ?? "Échec", "err");
    say(msg, "Flux ajouté", "ok");
    this.root.querySelector<HTMLInputElement>('[data-f="url"]')!.value = "";
    await loadCameras();
  }

  private async runScan(btn: HTMLButtonElement): Promise<void> {
    const msg = this.root.querySelector('[data-b="msg"]');
    btn.disabled = true;
    say(msg, "Scan en cours…");
    const r = await send<LanScanResponse>("POST", "/api/cameras/scan");
    btn.disabled = false;
    if (!r.ok || !r.data) return say(msg, r.error ?? "Échec du scan", "err");
    this.scan = r.data;
    say(msg, `${r.data.findings.length} trouvée(s) sur ${r.data.scanned_hosts} hôtes`, "ok");
    this.set("scan", `${r.data.deco_nat_warning ? `<p class="warn">${ic("alert", 14)} Le Deco est en mode routeur : les appareils derrière lui (192.168.x.x) sont invisibles. Passez-le en point d’accès puis relancez.</p>` : ""}
      ${r.data.findings.map((f, i) => `<div class="row"><span class="nm"><b>${esc(f.name)}</b><small>${esc(f.ip)} · ${esc(f.detected_role)}${f.open_ports.length ? ` · ports ${f.open_ports.join(", ")}` : ""}</small></span>${f.suggested_url ? `<button type="button" class="btn sm" data-fill="${i}">Pré-remplir</button>` : ""}</div>`).join("")}`);
  }
}
