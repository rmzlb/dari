/* The twin on device pages: placed devices as dots, a top-down plan to place them (owners and admins),
   cameras with a view cone, and an owner for network devices. Placements belong to the active home. */
import { homeApi, send } from "./api";
import { sunPosition } from "./geometry";
import { activeHome, canManage, emit, isPrimary, S } from "./store";
import { modelFromHome, Twin, type TwinFrame } from "./twin";
import type { Placement, PlaceKind } from "./types";
import { esc, ic } from "./ui";

export interface PlaceItem { key: string; label: string; tone: "on" | "off" | "alert"; }

const LEVEL_NAME = (i: number) => (i === 0 ? "RDC" : i === 1 ? "1er" : `${i}e`);
const short = (email: string) => email.split("@")[0];

export function placementOf(kind: PlaceKind, key: string): Placement | undefined {
  return S.placements.find((p) => p.kind === kind && p.key === key);
}

/** Owner initial (everyone) — the owner itself is chosen in the placement bar. */
export function ownerBadge(kind: PlaceKind, key: string): string {
  const o = placementOf(kind, key)?.owner;
  return o ? `<span class="own" title="${esc(o)}">${esc(short(o).slice(0, 1).toUpperCase())}</span>` : "";
}

/** Pin button for owners and admins; filled when the device is on the plan. */
export function pinButton(kind: PlaceKind, key: string, label: string): string {
  if (!canManage()) return "";
  const p = placementOf(kind, key), on = p?.x != null;
  return `<button type="button" class="pin${on ? " on" : ""}" data-place="${esc(key)}" aria-label="${on ? "Déplacer" : "Placer"} ${esc(label)} sur le plan">${ic("pin", 14)}</button>`;
}

export class PlaceTwin {
  private twin: Twin;
  private bar: HTMLElement;
  private items: PlaceItem[] = [];
  private armed: string | null = null;
  private level = 0;
  private busy = false;
  private timer: number;

  constructor(private el: HTMLElement, private kind: PlaceKind) {
    el.classList.add("pt");
    el.innerHTML = `<div class="pt-stage"></div><div class="pt-bar" aria-live="polite"></div>`;
    this.twin = new Twin(el.querySelector<HTMLElement>(".pt-stage")!);
    this.bar = el.querySelector<HTMLElement>(".pt-bar")!;
    el.addEventListener("click", this.onClick);
    el.addEventListener("change", this.onChange);
    document.addEventListener("keydown", this.onKey);
    this.timer = window.setInterval(() => this.twin.setFrame(this.frame()), 60_000);
    this.refresh();
  }

  destroy(): void {
    clearInterval(this.timer);
    this.twin.destroy();
    document.removeEventListener("keydown", this.onKey);
  }

  setItems(items: PlaceItem[]): void {
    this.items = items;
    this.render();
  }

  /** Model, sunlight and markers again (home switched, placements or members changed). */
  refresh(): void {
    this.twin.setModel(modelFromHome(activeHome()));
    this.twin.setFrame(this.frame());
    this.render();
  }

  /** Placement mode for one device: the plan opens on its level. */
  arm(key: string): void {
    if (!canManage()) return;
    this.armed = key;
    this.level = placementOf(this.kind, key)?.level ?? 0;
    this.render();
    this.el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  private frame(): TwinFrame {
    const h = activeHome(), now = Date.now() / 1000;
    const sun = h && (h.lat || h.lon) ? sunPosition(now, h.lat, h.lon) : { alt: -90, dir: [0, 0, 1] as [number, number, number] };
    const prod = isPrimary() ? (S.snap?.enphase.production_w ?? 0) / 1000 : 0;
    return { consKw: null, prodKw: prod, gridKw: 0, talonKw: null, refKw: null, capKw: 6, sun, hasSolar: isPrimary() && !!S.snap?.sources.enphase_configured, quiet: true };
  }

  private render(): void {
    const byKey = new Map(this.items.map((i) => [i.key, i]));
    const markers = S.placements
      .filter((p) => p.kind === this.kind && p.x != null && p.y != null && byKey.has(p.key))
      .map((p) => ({ id: p.key, x: p.x!, y: p.y!, level: p.level, label: byKey.get(p.key)!.label, tone: byKey.get(p.key)!.tone, angle: this.kind === "camera" ? p.angle ?? 0 : null }));
    this.twin.setMarkers(markers);
    const item = this.armed ? byKey.get(this.armed) : undefined;
    this.el.hidden = !item && !S.placements.some((p) => p.kind === this.kind && p.x != null);
    if (!item) {
      this.armed = null;
      this.twin.setPlan(null);
      const n = markers.length, total = this.items.length;
      this.bar.innerHTML = total ? `<span class="s">${n ? `${n} / ${total} sur le plan` : "Aucun appareil sur le plan"}${canManage() ? ` · ${ic("pin", 12)} sur une ligne pour en placer un` : ""}</span>` : "";
      return;
    }
    this.twin.setPlan({ level: this.level, pick: (x, y) => void this.save({ x, y }) });
    const p = placementOf(this.kind, item.key), placed = p?.x != null, levels = this.twin.levels;
    const owners = this.kind === "lan" ? `<select data-owner aria-label="Propriétaire"><option value="">Sans propriétaire</option>${S.members.map((m) => `<option value="${esc(m.email)}"${m.email.toLowerCase() === (p?.owner ?? "") ? " selected" : ""}>${esc(short(m.email))}</option>`).join("")}</select>` : "";
    this.bar.innerHTML = `<span class="pt-t">${ic("pin", 14)}<b>${esc(item.label)}</b><small>${placed ? "touchez le plan pour le déplacer" : "touchez le plan pour le placer"}</small></span>
      <span class="pt-acts">
        ${levels > 1 ? `<span class="seg sm" role="group" aria-label="Niveau">${Array.from({ length: levels }, (_, i) => `<button type="button" data-level="${i}" aria-pressed="${i === this.level}">${LEVEL_NAME(i)}</button>`).join("")}</span>` : ""}
        ${this.kind === "camera" && placed ? `<button type="button" class="ibtn" data-turn="15" aria-label="Tourner à gauche">${ic("rotL", 14)}</button><button type="button" class="ibtn" data-turn="-15" aria-label="Tourner à droite">${ic("rotR", 14)}</button>` : ""}
        ${owners}
        ${placed ? `<button type="button" class="btn sm ghost" data-unplace>Retirer</button>` : ""}
        <button type="button" class="btn sm" data-done>Terminé</button>
      </span>
      <span class="msg" data-b="pt-msg"></span>`;
  }

  private onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const lv = t.closest<HTMLElement>("[data-level]");
    if (lv) {
      this.level = Number(lv.dataset.level);
      const p = this.armed ? placementOf(this.kind, this.armed) : undefined;
      if (p?.x != null) return void this.save({ level: this.level });
      return this.render();
    }
    const tn = t.closest<HTMLElement>("[data-turn]");
    if (tn && this.armed) {
      const a = placementOf(this.kind, this.armed)?.angle ?? 0;
      return void this.save({ angle: (((a + Number(tn.dataset.turn)) % 360) + 360) % 360 });
    }
    if (t.closest("[data-unplace]")) return void this.save({ x: null, y: null });
    if (t.closest("[data-done]")) {
      this.armed = null;
      this.render();
    }
  };

  private onChange = (e: Event) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-owner]");
    if (sel) void this.save({ owner: sel.value });
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && this.armed) {
      this.armed = null;
      this.render();
    }
  };

  /** Merges the change into the current placement and saves it; an unplaced device without owner is deleted. */
  private async save(change: Partial<Placement>): Promise<void> {
    const key = this.armed;
    if (!key || this.busy) return;
    const cur = placementOf(this.kind, key);
    const next: Placement = { kind: this.kind, key, level: this.level, x: cur?.x ?? null, y: cur?.y ?? null, angle: cur?.angle ?? (this.kind === "camera" ? 0 : null), owner: cur?.owner ?? "", ...change };
    if (change.x !== undefined) next.level = this.level;
    this.busy = true;
    const url = homeApi(S.homeId, `/placements/${this.kind}/${encodeURIComponent(key)}`);
    const empty = next.x == null && !next.owner;
    const r = empty ? await send("DELETE", url) : await send<Placement>("PUT", url, { level: next.level, x: next.x, y: next.y, angle: next.angle, owner: next.owner });
    this.busy = false;
    if (!r.ok) {
      const msg = this.bar.querySelector('[data-b="pt-msg"]');
      if (msg) {
        msg.textContent = r.error ?? "Échec";
        msg.className = "msg err";
      }
      return;
    }
    S.placements = [...S.placements.filter((p) => !(p.kind === this.kind && p.key === key)), ...(empty ? [] : [next])];
    emit("placements");
  }
}
