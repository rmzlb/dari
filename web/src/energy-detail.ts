/* Lower part of the energy page: inverters, electrical values, tariff, energy alerts, week heat map. */
import type { HeatmapResponse, TelemetrySnapshot } from "./types";
import { esc, eur, hm, nf } from "./ui";

const ENERGY_KINDS = ["power_habit", "grid_voltage", "enphase_offline"];

export function detailSkeleton(): string {
  return `
    <div class="zone dt-inv"><div class="dt-h"><span class="cap">Micro-onduleurs</span><span class="cap" data-b="inv-tot"></span></div><div class="inv" data-b="inv"></div></div>
    <div class="zone dt-elec"><div class="dt-h"><span class="cap">Électrique</span></div><div class="kv" data-b="elec"></div></div>
    <div class="zone dt-tar"><div class="dt-h"><span class="cap">Tarif</span></div><div class="kv" data-b="tarif"></div></div>
    <div class="zone dt-al"><div class="dt-h"><span class="cap">Alertes énergie</span></div><div class="rows" data-b="alerts"></div></div>
    <div class="zone dt-heat"><div class="dt-h"><span class="cap">7 jours heure par heure</span><span class="hm-leg" data-b="heat-leg"></span></div><div data-b="heat"></div></div>`;
}

export function renderDetail(root: HTMLElement, snap: TelemetrySnapshot): void {
  const en = snap.enphase;
  const set = (k: string, html: string) => { const el = root.querySelector(`[data-b="${k}"]`); if (el) el.innerHTML = html; };
  const invs = en.inverters ?? [];
  const peak = Math.max(230, ...invs.map((v) => v.max_watts));
  set("inv-tot", invs.length ? `${nf(invs.reduce((s, v) => s + v.watts, 0))} W` : "");
  set("inv", invs.length
    ? invs.map((v) => `<div class="inv-c" title="${esc(v.full_sn)} · max ${nf(v.max_watts)} W"><span class="inv-w">${nf(v.watts)}</span><span class="inv-bar"><i class="mx" style="height:${((v.max_watts / peak) * 100).toFixed(1)}%"></i><i style="height:${((v.watts / peak) * 100).toFixed(1)}%"></i></span><span class="inv-sn">${esc(v.sn)}</span></div>`).join("")
    : `<span class="empty">Aucun micro-onduleur</span>`);
  const kv = (k: string, v: string, u = "") => `<div><span>${k}</span><b>${v}${u ? `<small>${u}</small>` : ""}</b></div>`;
  set("elec", [
    kv("Tension", nf(en.voltage_v, 1), "V"), kv("Fréquence", nf(en.freq_hz, 2), "Hz"), kv("Courant", nf(en.current_a, 1), "A"),
    kv("Facteur P.", nf(en.power_factor, 2)), kv("Apparente", nf(en.apparent_va), "VA"),
  ].join(""));
  set("tarif", [
    kv("Plage", esc(snap.tariff_slot)), kv("Prix", nf(snap.tariff_eur_kwh, 4), "€/kWh"), kv("Maintenant", eur(snap.hourly_cost_eur), "/h"),
  ].join(""));
  const alerts = (snap.recent_anomalies ?? []).filter((a) => ENERGY_KINDS.includes(a.kind)).slice(0, 4);
  set("alerts", alerts.length
    ? alerts.map((a) => `<div class="row"><span class="t">${hm(a.ts)}</span><span class="nm">${esc(a.title)}</span></div>`).join("")
    : `<span class="empty">Aucune</span>`);
}

export function renderHeat(root: HTMLElement, heat: HeatmapResponse | null): void {
  const el = root.querySelector<HTMLElement>('[data-b="heat"]');
  const leg = root.querySelector<HTMLElement>('[data-b="heat-leg"]');
  if (!el || !heat) return;
  const thr = Math.max(1, heat.peak_thr_kw);
  const level = (v: number) => Math.min(6, Math.floor((v / thr) * 6));
  let html = '<div class="hm"><span></span>';
  for (let h = 0; h < 24; h++) html += `<span class="hl">${h % 6 ? "" : String(h).padStart(2, "0")}</span>`;
  html += '<span class="hl r">kWh</span>';
  heat.days.forEach((d) => {
    html += `<span class="dl${d.is_today ? " today" : ""}">${esc(d.label)}</span>`;
    d.hours.forEach((c, h) => {
      if (c.is_future) html += '<i class="c fut"></i>';
      else if (c.cons_kw == null) html += `<i class="c empty${c.is_now ? " now" : ""}"></i>`;
      else html += `<i class="c${c.is_now ? " now" : ""}" data-l="${level(c.cons_kw)}" title="${esc(d.label)} ${String(h).padStart(2, "0")} h · ${nf(c.cons_kw, 2)} kW"></i>`;
    });
    html += `<span class="tot">${d.cons_kwh > 0 ? nf(d.cons_kwh, 0) : "—"}</span>`;
  });
  el.innerHTML = html + "</div>";
  if (leg) leg.innerHTML = `0${[0, 1, 2, 3, 4, 5, 6].map((l) => `<i data-l="${l}"></i>`).join("")}${nf(thr, 1)} kW`;
}
