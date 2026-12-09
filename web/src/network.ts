/* Network page: devices online and unknown ones first, throughput lanes, then devices, journal and box details. */
import { getJSON, send } from "./api";
import { alpha, axisLabel, mountChart, palette, tipRow, tooltip, type Chart } from "./charts";
import { ownerBadge, pinButton, PlaceTwin } from "./place";
import { activeHa, canManage, canManagePrimary, emit, isPrimary, loadHa, S, type Page, type Topic } from "./store";
import type { FreeboxHost, NetPoint, TelemetrySnapshot } from "./types";
import { ago, esc, hm, ic, nf, say } from "./ui";

type Filter = "active" | "all" | "wifi" | "eth" | "unknown";
const FILTERS: [Filter, string][] = [["active", "En ligne"], ["all", "Tous"], ["wifi", "Wi-Fi"], ["eth", "Ethernet"], ["unknown", "Inconnus"]];
const NET_KINDS = ["new_mac", "freebox_cpu", "freebox_upload", "freebox_offline"];
const label = (h: FreeboxHost) => h.custom_name || h.name || h.vendor || h.mac;

function uptime(raw: string | null | undefined): string {
  if (!raw) return "—";
  const j = raw.match(/(\d+)\s*jour/i)?.[1], h = raw.match(/(\d+)\s*heure/i)?.[1], m = raw.match(/(\d+)\s*min/i)?.[1];
  if (j) return `${j} j ${h ?? "0"} h`;
  if (h) return `${h} h ${m ?? "0"} min`;
  return m ? `${m} min` : raw.slice(0, 14);
}

export class NetworkPage implements Page {
  private root!: HTMLElement;
  private chart: { chart: Chart; dispose: () => void } | null = null;
  private range: "1h" | "24h" = "24h";
  private filter: Filter = "active";
  private search = "";
  private timer = 0;
  private pt: PlaceTwin | null = null;

  mount(root: HTMLElement): void {
    this.root = root;
    if (!isPrimary()) return this.mountSecondary();
    root.innerHTML = `
      <section class="nw">
        <h1 class="sr">Réseau</h1>
        <div class="en-top">
          <div class="en-hero">
            <div class="cap" data-b="hcap">Réseau</div>
            <div class="hero" data-b="hero"><span class="na">—</span></div>
            <div class="stats" data-b="stats"></div>
          </div>
          <div class="en-twin" data-b="twin"></div>
          <div class="en-gaps" data-b="alert"></div>
        </div>
        <div class="zone nw-chart">
          <div class="hx-h"><span class="cap">Activité</span>
            <div class="seg" role="group" aria-label="Fenêtre"><button type="button" data-range="1h">1 h</button><button type="button" data-range="24h">24 h</button></div>
            <span class="nw-cum" data-b="cum"></span>
          </div>
          <div class="nw-lanes"><div class="chart" data-b="chart"></div></div>
        </div>
        <div class="nw-grid">
          <div class="zone nw-dev">
            <div class="dt-h"><span class="cap">Appareils <em data-b="count"></em></span>
              <input type="search" data-b="search" placeholder="Nom, IP, MAC…" aria-label="Rechercher un appareil" />
            </div>
            <div class="seg wrap" role="group" aria-label="Filtre">${FILTERS.map(([k, l]) => `<button type="button" data-filter="${k}">${l}</button>`).join("")}</div>
            <div class="tbl" data-b="devices"></div>
          </div>
          <div class="nw-side">
            <div class="zone"><div class="dt-h"><span class="cap">Journal</span></div><div class="rows" data-b="journal"></div></div>
            <div class="zone"><div class="dt-h"><span class="cap">Contrôles</span><b class="score" data-b="score"></b></div><div class="rows" data-b="checks"></div></div>
            <div class="zone"><div class="dt-h"><span class="cap">Freebox</span></div><div class="kv" data-b="box"></div></div>
          </div>
        </div>
        <div class="zone nw-ports"><div class="dt-h"><span class="cap">Switch</span></div><div class="ports" data-b="ports"></div></div>
      </section>`;
    this.chart = mountChart(root.querySelector<HTMLElement>('[data-b="chart"]')!);
    this.pt = new PlaceTwin(root.querySelector<HTMLElement>('[data-b="twin"]')!, "lan");
    root.addEventListener("click", this.onClick);
    root.querySelector<HTMLInputElement>('[data-b="search"]')!.addEventListener("input", (e) => {
      this.search = (e.target as HTMLInputElement).value.trim().toLowerCase();
      if (S.snap) this.renderDevices(S.snap);
    });
    this.applyQuery();
    this.mark();
    this.loadHistory();
    this.timer = window.setInterval(() => this.loadHistory(), 60_000);
    this.render();
  }

  update(t: Topic): void {
    if (t === "query") this.applyQuery();
    if ((t === "snap" || t === "placements" || t === "members") && isPrimary()) this.render();
    if (t === "ha" && !isPrimary()) this.renderSecondary();
    if (t === "homes" || t === "home") this.pt?.refresh();
  }

  unmount(): void {
    clearInterval(this.timer);
    this.chart?.dispose();
    this.pt?.destroy();
    this.chart = this.pt = null;
    this.root.removeEventListener("click", this.onClick);
  }

  /** A device picked in ⌘K: show it whatever its state. */
  private applyQuery(): void {
    if (!S.netQuery) return;
    const input = this.root.querySelector<HTMLInputElement>('[data-b="search"]');
    if (input) input.value = S.netQuery;
    this.search = S.netQuery.toLowerCase();
    this.filter = "all";
    S.netQuery = "";
    this.mark();
    if (S.snap) this.renderDevices(S.snap);
    input?.scrollIntoView({ block: "center" });
  }

  private set(k: string, html: string): void {
    const el = this.root.querySelector(`[data-b="${k}"]`);
    if (el) el.innerHTML = html;
  }

  private mark(): void {
    this.root.querySelectorAll<HTMLElement>("[data-range]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === this.range)));
    this.root.querySelectorAll<HTMLElement>("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === this.filter)));
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const pin = t.closest<HTMLElement>("[data-place]");
    if (pin) return this.pt?.arm(pin.dataset.place!);
    const r = t.closest<HTMLElement>("[data-range]");
    if (r) {
      this.range = r.dataset.range as "1h" | "24h";
      this.mark();
      return this.loadHistory();
    }
    const f = t.closest<HTMLElement>("[data-filter]");
    if (f) {
      this.filter = f.dataset.filter as Filter;
      this.mark();
      if (S.snap) this.renderDevices(S.snap);
      return;
    }
    const tr = t.closest<HTMLButtonElement>("[data-trust]");
    if (tr) {
      const mac = tr.dataset.trust!, next = tr.dataset.next === "1";
      tr.disabled = true;
      const res = await send("POST", `/api/devices/${encodeURIComponent(mac)}`, { trusted: next });
      tr.disabled = false;
      if (!res.ok) return say(this.root.querySelector('[data-b="alert-msg"]'), res.error ?? "Échec", "err");
      const h = S.snap?.freebox.hosts.find((x) => x.mac === mac);
      if (h && S.snap) {
        h.trusted = next;
        if (next) S.snap.active_anomalies = S.snap.active_anomalies.filter((a) => !a.detail.includes(mac));
        emit("snap");
      }
    }
  };

  private async loadHistory(): Promise<void> {
    const pts = await getJSON<NetPoint[]>(`/api/network-history?range=${this.range}`);
    if (!pts || !this.chart) return;
    const c = palette(), x = (p: NetPoint) => p.ts * 1000;
    /* Break the lines where sampling stopped instead of drawing a ramp across the outage. */
    const diffs = pts.slice(1).map((p, i) => p.ts - pts[i].ts).sort((a, b) => a - b);
    const typical = diffs[Math.floor(diffs.length / 2)] ?? 60;
    const line = (v: (p: NetPoint) => number) => pts.flatMap((p, i) => {
      const prev = pts[i - 1];
      const gap: [number, null][] = prev && p.ts - prev.ts > typical * 3 ? [[(prev.ts + typical) * 1000, null]] : [];
      return [...gap, [x(p), v(p)] as [number, number]];
    });
    const grids = [{ top: 24, height: "24%" }, { top: "38%", height: "22%" }, { top: "68%", height: "20%" }].map((g) => ({ ...g, left: 44, right: 8 }));
    const lane = (i: number, name: string) => ({
      xAxis: { type: "time", gridIndex: i, axisLine: { lineStyle: { color: c.line } }, axisTick: { show: false }, splitLine: { show: false },
        axisLabel: i === 2 ? axisLabel(c, { hideOverlap: true, formatter: (v: number) => hm(v / 1000) }) : { show: false } },
      yAxis: { type: "value", gridIndex: i, splitNumber: 2, name, nameLocation: "end", nameGap: 6, nameTextStyle: { color: c.ink3, fontSize: 10.5, fontFamily: c.fm, align: "left" },
        axisLine: { show: false }, splitLine: { lineStyle: { color: c.line } }, axisLabel: axisLabel(c), minInterval: i === 2 ? 1 : 0 },
    });
    const lanes = [lane(0, "↓ Mb/s"), lane(1, "↑ Mb/s"), lane(2, "Appareils")];
    this.chart.chart.setOption({
      animation: false,
      grid: grids,
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: tooltip(c, (params: unknown) => {
        const arr = params as { seriesIndex: number; value: [number, number] }[];
        if (!arr?.length) return "";
        const v = (i: number) => arr.find((p) => p.seriesIndex === i)?.value[1];
        return `<div class="tt-t">${hm(arr[0].value[0] / 1000)}</div>${tipRow(c.ink, `${nf(v(0), 1)} Mb/s`, "Descendant")}${tipRow(c.ink2, `${nf(v(1), 2)} Mb/s`, "Montant")}${tipRow(c.ok, nf(v(2)), "Appareils actifs")}`;
      }),
      xAxis: lanes.map((l) => l.xAxis),
      yAxis: lanes.map((l) => l.yAxis),
      series: [
        { type: "line", xAxisIndex: 0, yAxisIndex: 0, data: line((p) => p.down_mbps), showSymbol: false, lineStyle: { width: 1.6, color: c.ink }, itemStyle: { color: c.ink }, areaStyle: { color: alpha(c.ink, 0.08) } },
        { type: "line", xAxisIndex: 1, yAxisIndex: 1, data: line((p) => p.up_mbps), showSymbol: false, lineStyle: { width: 1.6, color: c.ink2 }, itemStyle: { color: c.ink2 } },
        { type: "line", xAxisIndex: 2, yAxisIndex: 2, step: "end", data: line((p) => p.lan_active), showSymbol: false, lineStyle: { width: 1.6, color: c.ok }, itemStyle: { color: c.ok } },
      ],
    }, { notMerge: true });
  }

  private render(): void {
    const snap = S.snap;
    if (!snap) return;
    const fbx = snap.freebox, hosts = fbx.hosts ?? [], sec = fbx.security, cx = fbx.connection;
    const active = hosts.filter((h) => h.active).length, offline = fbx.stale || !fbx.info.reachable;
    this.set("hcap", `Appareils en ligne · ${offline ? '<span class="alr">Freebox injoignable</span>' : hm(snap.ts)}`);
    this.set("hero", offline ? '<span class="na">—</span>' : `${active}<span class="u">/ ${hosts.length}</span>`);
    const cpu = fbx.system?.temp_cpu ?? null, hot = cpu != null && cpu >= snap.settings.alert_freebox_cpu_c;
    this.set("stats", [
      `<div class="st-i"><span class="cap">Descendant</span><b>${nf(cx?.rate_down_mbps, 1)}<small>Mb/s</small></b></div>`,
      `<div class="st-i"><span class="cap">Montant</span><b>${nf(cx?.rate_up_mbps, 2)}<small>Mb/s</small></b></div>`,
      `<div class="st-i"><span class="cap">Sécurité</span><b class="${!offline && sec.score < 70 ? "alr" : ""}">${offline ? "—" : nf(sec.score)}<small>/100</small></b></div>`,
      `<div class="st-i"><span class="cap">CPU box</span><b class="${hot ? "alr" : ""}">${nf(cpu)}<small>°C</small></b></div>`,
    ].join(""));
    this.set("cum", cx ? `Cumul <b>↓ ${nf(cx.bytes_down_gb, 0)} Go</b> · <b>↑ ${nf(cx.bytes_up_gb, 0)} Go</b>` : "");
    this.renderAlert(snap, offline);
    this.renderDevices(snap);
    this.renderSide(snap);
    this.pt?.setItems(hosts.map((h) => ({ key: h.mac, label: label(h), tone: !h.trusted ? "alert" : h.active ? "on" : "off" })));
  }

  private renderAlert(snap: TelemetrySnapshot, offline: boolean): void {
    const unknown = snap.freebox.hosts.filter((h) => h.active && !h.trusted);
    const manage = canManagePrimary();
    if (offline && !unknown.length) {
      this.set("alert", `<div class="zone nw-ok"><span class="cap">${ic("shield", 14)} Sécurité</span><b>Inconnue</b><span class="s">Freebox injoignable</span></div>`);
      return;
    }
    if (!unknown.length) {
      const s = snap.freebox.security;
      this.set("alert", `<div class="zone nw-ok"><span class="cap">${ic("shield", 14)} Sécurité</span><b>Aucun appareil inconnu</b><span class="s">DMZ ${s.dmz_enabled ? "active" : "off"} · ${s.port_forwards_count} redirection${s.port_forwards_count > 1 ? "s" : ""}${s.double_nat_detected ? " · double NAT" : ""}</span></div>`);
      return;
    }
    this.set("alert", `<div class="lit nw-alert">
      <span class="cap">${ic("alert", 14)} ${unknown.length} appareil${unknown.length > 1 ? "s" : ""} inconnu${unknown.length > 1 ? "s" : ""}</span>
      <ul>${unknown.slice(0, 4).map((h) => `<li><b>${esc(label(h))}</b><span>${esc(h.ip || "—")} · ${esc(h.vendor || (h.is_private_mac ? "MAC privée" : "fabricant inconnu"))}</span>
        ${manage ? `<button type="button" class="btn sm" data-trust="${esc(h.mac)}" data-next="1">${ic("check", 13)} Faire confiance</button>` : ""}</li>`).join("")}</ul>
      <span class="msg" data-b="alert-msg"></span>
    </div>`);
  }

  private renderDevices(snap: TelemetrySnapshot): void {
    const hosts = snap.freebox.hosts ?? [], q = this.search, manage = canManagePrimary();
    const rows = hosts.filter((h) => {
      if (this.filter === "active" && !h.active) return false;
      if (this.filter === "wifi" && !h.link_type.startsWith("Wi-Fi")) return false;
      if (this.filter === "eth" && !h.link_type.startsWith("Ethernet")) return false;
      if (this.filter === "unknown" && h.trusted) return false;
      return !q || `${label(h)} ${h.name} ${h.ip} ${h.mac} ${h.vendor} ${h.link_type}`.toLowerCase().includes(q);
    }).sort((a, b) => Number(a.trusted) - Number(b.trusted) || Number(b.active) - Number(a.active) || label(a).localeCompare(label(b), "fr"));
    this.set("count", `${rows.length} / ${hosts.length}`);
    this.set("devices", rows.length ? rows.map((h) => {
      const st = !h.trusted ? "unk" : h.active ? "on" : "off";
      const link = h.link_type ? `${esc(h.link_type)}${h.signal_dbm != null ? ` · ${h.signal_dbm} dBm` : ""}` : "—";
      return `<div class="tr ${st}" title="${esc(h.mac)}">
        <i class="dot"></i>
        <span class="nm"><span class="nm-l"><b>${esc(label(h))}</b>${ownerBadge("lan", h.mac)}${pinButton("lan", h.mac, label(h))}</span><small>${esc(h.vendor || (h.is_private_mac ? "MAC privée" : ""))}</small></span>
        <span class="m c-link">${link}</span>
        <span class="m c-ip">${esc(h.ip || "—")}</span>
        <span class="m c-act">${h.active ? "en ligne" : ago(h.last_seen, snap.ts)}</span>
        ${manage ? `<button type="button" class="btn sm c-trust${h.trusted ? " ghost" : ""}" data-trust="${esc(h.mac)}" data-next="${h.trusted ? "0" : "1"}">${h.trusted ? "Fiable" : "Approuver"}</button>` : `<span class="m c-trust">${h.trusted ? "fiable" : "inconnu"}</span>`}
      </div>`;
    }).join("") : `<span class="empty">Aucun appareil</span>`);
  }

  private renderSide(snap: TelemetrySnapshot): void {
    const fbx = snap.freebox, sec = fbx.security;
    const alerts = (snap.recent_anomalies ?? []).filter((a) => NET_KINDS.includes(a.kind)).map((a) => ({ ts: a.ts, tag: "Alerte", cls: "hot", name: a.title }));
    const events = (snap.lan_events ?? []).map((e) => ({ ts: e.ts, tag: e.event === "joined" ? "Arrivée" : e.event === "left" ? "Départ" : "Nouveau", cls: e.event === "new_device" ? "hot" : "", name: e.name }));
    const journal = [...alerts, ...events].sort((a, b) => b.ts - a.ts).slice(0, 8);
    this.set("journal", journal.length ? journal.map((r) => `<div class="row"><span class="t">${hm(r.ts)}</span><span class="tag ${r.cls}">${r.tag}</span><span class="nm">${esc(r.name)}</span></div>`).join("") : `<span class="empty">Rien de récent</span>`);
    this.set("score", `${nf(sec.score)}<small>/100</small>`);
    this.set("checks", (sec.checks ?? []).map((c) => `<div class="row chk"><i class="dot ${c.status}"></i><span class="nm">${esc(c.label)}<small>${esc(c.detail)}</small></span></div>`).join("") || `<span class="empty">—</span>`);
    const sys = fbx.system;
    this.set("box", [
      ["Modèle", esc(fbx.info.box_model_name ?? "—")], ["Firmware", esc(sys?.firmware ?? "—")], ["En service", esc(uptime(sys?.uptime))],
      ["CPU", `${nf(sys?.temp_cpu)}<small>°C</small>`], ["Boîtier", `${nf(sys?.temp_box)}<small>°C</small>`], ["Ventilateur", `${nf(sys?.fan_rpm)}<small>tr/min</small>`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join(""));
    this.set("ports", (fbx.switch_ports ?? []).map((p) => `<div class="port ${p.link === "up" ? "up" : ""}"><b>${esc(p.name)}</b><span class="m">${p.link === "up" ? `${esc(p.speed)} Mb/s` : "libre"}</span><small>${esc(p.devices.join(", "))}</small></div>`).join("") || `<span class="empty">—</span>`);
  }

  /* Secondary homes have no Freebox: presence comes from Home Assistant trackers. */
  private mountSecondary(): void {
    this.root.innerHTML = `
      <section class="nw">
        <h1 class="sr">Réseau</h1>
        <div class="en-top">
          <div class="en-hero"><div class="cap" data-b="hcap">Présence</div><div class="hero" data-b="hero"><span class="na">—</span></div></div>
          <div class="en-twin" data-b="twin"></div>
          <div class="en-gaps" data-b="side"></div>
        </div>
        <div class="zone"><div class="dt-h"><span class="cap">Traceurs Home Assistant</span></div><div class="rows" data-b="trackers"></div></div>
      </section>`;
    this.pt = new PlaceTwin(this.root.querySelector<HTMLElement>('[data-b="twin"]')!, "lan");
    this.timer = window.setInterval(() => loadHa(), 30_000);
    this.renderSecondary();
  }

  private renderSecondary(): void {
    const ha = activeHa();
    if (!ha?.configured) {
      this.set("hero", '<span class="na">—</span>');
      this.set("side", canManage() ? `<a class="cta" href="#settings/maison">${ic("plug", 15)}<span>Connecter Home Assistant</span></a>` : "");
      this.set("trackers", `<span class="empty">Home Assistant non connecté</span>`);
      return;
    }
    const home = ha.trackers.filter((t) => t.state === "home");
    this.set("hcap", `Présents · ${ha.reachable ? "Home Assistant" : '<span class="alr">injoignable</span>'}`);
    this.set("hero", `${home.length}<span class="u">/ ${ha.trackers.length}</span>`);
    this.set("side", "");
    this.set("trackers", ha.trackers.length ? ha.trackers.map((t) => `<div class="row"><i class="dot ${t.state === "home" ? "ok" : ""}"></i><span class="nm">${esc(t.name)}</span><span class="m">${t.state === "home" ? "présent" : t.state === "not_home" ? "absent" : esc(t.state)}</span></div>`).join("") : `<span class="empty">Aucun traceur</span>`);
  }
}
