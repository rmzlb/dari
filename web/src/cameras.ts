/* Cameras page: live WebRTC streams for Home Assistant cameras (Nest, etc.) + local go2rtc relay.
   WebRTC sessions run ONLY while this page is active and the browser tab is visible; leaving the
   page or hiding the tab immediately closes the WebSocket so HA tears down the cloud stream. */
import { homeApi, send } from "./api";
import { HaFlow } from "./ha-flow";
import { pinButton, placementOf, PlaceTwin } from "./place";
import { activeHa, activeHome, canManage, canManagePrimary, isPrimary, loadCameras, loadHa, S, type Page, type Topic } from "./store";
import type { CameraPublic, HaEntity, LanScanResponse } from "./types";
import { esc, ic, say, val } from "./ui";

type Mode = "mp4" | "mjpeg" | "snap";
const CAM_DRIVERS: [handler: string, name: string, local: boolean][] = [["blink", "Blink", false], ["reolink", "Reolink", true], ["tplink", "Tapo", true]];

interface RtcHandle {
  stop: () => void;
}

function startHaWebRtc(
  homeId: string,
  entityId: string,
  video: HTMLVideoElement,
  onState: (state: "connecting" | "live" | "fallback", detail?: string) => void,
): RtcHandle {
  let closed = false;
  let ws: WebSocket | null = null;
  let pc: RTCPeerConnection | null = null;
  let sessionId: string | null = null;
  const pendingCands: RTCIceCandidateInit[] = [];
  let gatherTimer: number | null = null;

  const stop = () => {
    if (closed) return;
    closed = true;
    if (gatherTimer != null) { window.clearTimeout(gatherTimer); gatherTimer = null; }
    try { ws?.close(); } catch { /* noop */ }
    try { pc?.close(); } catch { /* noop */ }
    ws = null;
    pc = null;
    video.pause();
    video.srcObject = null;
  };

  onState("connecting");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${location.host}${homeApi(homeId, `/ha/camera/${encodeURIComponent(entityId)}/webrtc`)}`;
  ws = new WebSocket(wsUrl);

  const sendCand = (cand: RTCIceCandidateInit) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!sessionId) { pendingCands.push(cand); return; }
    ws.send(JSON.stringify({ type: "candidate", session_id: sessionId, candidate: cand }));
  };

  ws.onerror = () => { if (!closed) { stop(); onState("fallback", "WebSocket indisponible"); } };
  ws.onclose = () => { if (!closed && !video.srcObject) { stop(); onState("fallback"); } };

  ws.onmessage = async (ev) => {
    if (closed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
    const type = String(msg.type ?? "");

    if (type === "error") {
      stop();
      onState("fallback", String(msg.message ?? "WebRTC non supporté"));
      return;
    }

    if (type === "config") {
      try {
        const cfg = (msg.config ?? {}) as { configuration?: RTCConfiguration; dataChannel?: string };
        const rtcCfg: RTCConfiguration = cfg.configuration?.iceServers?.length
          ? cfg.configuration
          : { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
        pc = new RTCPeerConnection(rtcCfg);
        const media = new MediaStream();
        video.srcObject = media;

        pc.ontrack = (e) => {
          if (e.streams?.[0]) {
            video.srcObject = e.streams[0];
          } else {
            media.addTrack(e.track);
          }
          void video.play().catch(() => { /* autoplay guard */ });
          onState("live");
        };

        pc.onconnectionstatechange = () => {
          if (!pc || closed) return;
          if (pc.connectionState === "connected") onState("live");
          else if (pc.connectionState === "failed") { stop(); onState("fallback", "Connexion WebRTC interrompue"); }
        };

        // Google Nest SDM strictly requires audio + video recvonly transceivers + dataChannel
        pc.addTransceiver("audio", { direction: "recvonly" });
        pc.addTransceiver("video", { direction: "recvonly" });
        pc.createDataChannel(cfg.dataChannel || "dataSendChannel");

        let offerSent = false;
        const sendOffer = () => {
          if (offerSent || closed || !pc?.localDescription || !ws || ws.readyState !== WebSocket.OPEN) return;
          offerSent = true;
          if (gatherTimer != null) { window.clearTimeout(gatherTimer); gatherTimer = null; }
          ws.send(JSON.stringify({ type: "offer", offer: pc.localDescription.sdp }));
        };

        pc.onicecandidate = (e) => {
          if (closed) return;
          if (e.candidate) {
            if (offerSent) sendCand(e.candidate.toJSON());
          } else {
            sendOffer();
          }
        };

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (pc.iceGatheringState === "complete") {
          sendOffer();
        } else {
          gatherTimer = window.setTimeout(sendOffer, 2200);
        }
      } catch (err) {
        stop();
        onState("fallback", String(err));
      }
      return;
    }

    if (type === "session" && typeof msg.sessionId === "string") {
      sessionId = msg.sessionId;
      while (pendingCands.length) sendCand(pendingCands.shift()!);
      return;
    }

    if (type === "answer" && typeof msg.answer === "string" && pc) {
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: msg.answer });
      } catch (err) {
        stop();
        onState("fallback", String(err));
      }
      return;
    }

    if (type === "candidate" && msg.candidate && pc) {
      try {
        await pc.addIceCandidate(msg.candidate as RTCIceCandidateInit);
      } catch { /* ignore late candidates */ }
    }
  };

  return { stop };
}

export class CamerasPage implements Page {
  private root!: HTMLElement;
  private modes: Record<string, Mode> = {};
  private pausedRtc: Record<string, boolean> = {};
  private rtcSessions = new Map<string, RtcHandle>();
  private hideTimer: number | null = null;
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
    root.addEventListener("change", this.onChange);
    document.addEventListener("visibilitychange", this.onVisibility);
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
    if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.stopAllRtc();
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.flow.destroy();
    this.pt?.destroy();
    this.pt = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.root.removeEventListener("click", this.onClick);
    this.root.removeEventListener("change", this.onChange);
    this.root.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.srcObject = null; v.load(); });
  }

  private onVisibility = () => {
    if (document.hidden) {
      if (this.hideTimer != null) window.clearTimeout(this.hideTimer);
      this.hideTimer = window.setTimeout(() => {
        this.hideTimer = null;
        if (!document.hidden) return;
        this.stopAllRtc();
        this.root.querySelectorAll<HTMLElement>("[data-rtc-status]").forEach((el) => {
          el.textContent = "En pause (onglet masqué)";
        });
      }, 15_000);
    } else {
      if (this.hideTimer != null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; }
      for (const c of this.haCams()) {
        if (!this.pausedRtc[c.entity_id] && !this.rtcSessions.has(c.entity_id)) {
          this.startOneRtc(c.entity_id);
        }
      }
    }
  };

  private stopRtc(entityId: string): void {
    const h = this.rtcSessions.get(entityId);
    if (h) {
      h.stop();
      this.rtcSessions.delete(entityId);
    }
  }

  private stopAllRtc(): void {
    this.rtcSessions.forEach((h) => h.stop());
    this.rtcSessions.clear();
  }

  private startOneRtc(entityId: string): void {
    if (document.hidden || this.pausedRtc[entityId]) return;
    this.stopRtc(entityId);
    const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(entityId)}"]`);
    if (!card) return;
    const video = card.querySelector<HTMLVideoElement>("video");
    const img = card.querySelector<HTMLImageElement>("img");
    const st = card.querySelector<HTMLElement>("[data-rtc-status]");
    if (!video) return;

    video.hidden = false;
    if (img) img.hidden = true;
    const handle = startHaWebRtc(S.homeId, entityId, video, (state, detail) => {
      if (state === "connecting") {
        if (st) st.textContent = "Connexion WebRTC…";
      } else if (state === "live") {
        if (st) st.textContent = "En direct · WebRTC";
        video.hidden = false;
        if (img) img.hidden = true;
      } else {
        video.hidden = true;
        if (img) {
          img.hidden = false;
          if (img.dataset.snap) img.src = `${img.dataset.snap}?t=${Date.now()}`;
        }
        const btn = card.querySelector<HTMLButtonElement>(`[data-rtc-toggle="${CSS.escape(entityId)}"]`);
        if (btn && !this.pausedRtc[entityId]) {
          this.pausedRtc[entityId] = true;
          btn.textContent = "Réessayer";
        }
        if (st) {
          const d = detail ?? "";
          st.textContent = /429|Too Many Requests|RESOURCE_EXHAUSTED/i.test(d)
            ? "Quota Google Nest (max 5 flux/min) — cliquez Réessayer dans ~60 s"
            : /not available for streaming/i.test(d)
            ? "Caméra hors ligne ou flux désactivé dans Google Home"
            : d ? `Indisponible · ${d.slice(0, 60)}` : "Home Assistant · photo / 10 s";
        }
      }
    });
    this.rtcSessions.set(entityId, handle);
  }

  private startActiveRtc(): void {
    if (document.hidden) return;
    for (const c of this.haCams()) {
      if (!this.pausedRtc[c.entity_id]) this.startOneRtc(c.entity_id);
    }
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
    if (!S.homesLoaded && ha.length) return;
    const key = JSON.stringify([S.homeId, local.map((c) => [c.id, this.modes[c.id] ?? "mp4"]), ha.map((c) => c.entity_id), canManagePrimary(), canManage()]);
    if (key === this.drawn) return;
    this.drawn = key;
    this.stopAllRtc();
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
        const paused = !!this.pausedRtc[c.entity_id];
        const isOwner = activeHome()?.my_role === "owner";
        const batt = c.battery_pct != null ? `<span class="tag${c.battery_pct <= 20 ? " alr" : ""}" title="Batterie">${ic("battery", 12)} ${c.battery_pct}%</span>` : "";
        const assignSel = isOwner && S.homes.length > 1
          ? `<select class="cam-home-sel" data-assign-cam="${esc(c.entity_id)}" title="Maison autorisée à voir cette caméra">
              ${S.homes.map((hm) => `<option value="${esc(hm.id)}"${hm.id === S.homeId ? " selected" : ""}>${esc(hm.name)}</option>`).join("")}
              <option value="__hidden__">Masquer</option>
            </select>`
          : "";
        return `<figure class="cam" data-ha-cam="${esc(c.entity_id)}">
          <div class="cam-v">
            <video autoplay muted playsinline controls${paused ? " hidden" : ""}></video>
            <img alt="${esc(c.name)}" data-snap="${esc(url)}" src="${esc(url)}?t=${t}"${paused ? "" : " hidden"} />
          </div>
          <figcaption>
            <span><b>${esc(c.name)}</b><small data-rtc-status>${paused ? "En pause · éco" : "Connexion WebRTC…"}</small></span>
            ${batt}
            ${assignSel}
            ${pinButton("camera", c.entity_id, c.name)}
            <button type="button" class="btn sm" data-rtc-toggle="${esc(c.entity_id)}">${paused ? "Direct" : "Pause"}</button>
          </figcaption>
        </figure>`;
      }),
    ];
    this.set("grid", cards.length ? cards.join("") : `<div class="zone empty-big">${ic("cam", 20)}<span>Aucune caméra</span></div>`);
    this.startActiveRtc();
  }

  /** Pin state follows placements without re-rendering the streams. */
  private syncPins(): void {
    this.root.querySelectorAll<HTMLElement>(".cams [data-place]").forEach((b) => b.classList.toggle("on", placementOf("camera", b.dataset.place!)?.x != null));
  }

  private refreshSnapshots(): void {
    if (document.hidden) return;
    const t = Date.now();
    this.root.querySelectorAll<HTMLImageElement>("img[data-snap]").forEach((img) => {
      if (!img.hidden && img.dataset.snap) img.src = `${img.dataset.snap}?t=${t}`;
    });
  }


  private onChange = async (e: Event) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-assign-cam]");
    if (!sel) return;
    const entity_id = sel.dataset.assignCam!;
    const target_home_id = sel.value;
    sel.disabled = true;
    const r = await send("PUT", homeApi(S.homeId, "/ha/entities/assign"), { entity_id, target_home_id });
    sel.disabled = false;
    if (r.ok) {
      this.stopRtc(entity_id);
      this.drawn = "";
      await loadHa(S.homeId);
      if (target_home_id !== "__hidden__" && target_home_id !== S.homeId) {
        void loadHa(target_home_id);
      }
    }
  };

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const rtcBtn = t.closest<HTMLButtonElement>("[data-rtc-toggle]");
    if (rtcBtn) {
      const eid = rtcBtn.dataset.rtcToggle!;
      const nowPaused = !this.pausedRtc[eid];
      this.pausedRtc[eid] = nowPaused;
      rtcBtn.textContent = nowPaused ? "Direct" : "Pause";
      const card = this.root.querySelector<HTMLElement>(`[data-ha-cam="${CSS.escape(eid)}"]`);
      const st = card?.querySelector<HTMLElement>("[data-rtc-status]");
      if (nowPaused) {
        this.stopRtc(eid);
        const v = card?.querySelector<HTMLVideoElement>("video");
        const img = card?.querySelector<HTMLImageElement>("img");
        if (v) v.hidden = true;
        if (img) img.hidden = false;
        if (st) st.textContent = "En pause · éco";
      } else {
        this.startOneRtc(eid);
      }
      return;
    }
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
