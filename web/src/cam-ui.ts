/* Shared by the camera wall, the studio and the history: one naming scheme, one tile state vocabulary, one event card. */
import { homeApi, send } from "./api";
import { S } from "./store";
import type { HaEntity, NotificationItem } from "./types";
import { esc, hm, ic } from "./ui";

export type TileState = "live" | "connecting" | "standby" | "offline";

export const STATE_LABEL: Record<TileState, string> = {
  live: "Direct",
  connecting: "Connexion",
  standby: "Veille",
  offline: "Hors ligne",
};

/** "Caméra - Derrière la maison" → "Derrière la maison". */
export function camName(raw: string): string {
  const n = raw.replace(/^\s*cam[ée]ra\s*[-–—:·]\s*/i, "").trim();
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : raw;
}

export function eventCamName(it: NotificationItem, cams: HaEntity[]): string {
  const cam = it.entity_id ? cams.find((c) => c.entity_id === it.entity_id) : undefined;
  return camName(cam?.name ?? (it.detail.split("·")[0].trim() || "Caméra"));
}

export function eventMedia(it: NotificationItem, kind: "image" | "video", bust: number): string {
  return `${homeApi(S.homeId, `/notifications/${it.id}/${kind}`)}?v=${bust}`;
}

/** Orange marks only what nobody has looked at yet. */
export function eventCardHtml(it: NotificationItem, o: { attr: string; label: string; bust: number; on?: boolean }): string {
  const media = it.has_image
    ? `<img src="${esc(eventMedia(it, "image", o.bust))}" alt="" loading="lazy" />`
    : `<span class="ev-ph">${ic("cam", 18)}</span>`;
  return `<button type="button" class="ev-card${it.read ? "" : " is-new"}${o.on ? " on" : ""}" ${o.attr}>
    <span class="ev-media">${media}${it.has_video ? `<i class="ev-play">${ic("play", 11)}</i>` : ""}</span>
    <span class="ev-t"><b>${esc(it.title)}</b><small>${esc(o.label)} · ${hm(it.ts)}</small></span>
  </button>`;
}

export async function markEventSeen(it: NotificationItem): Promise<void> {
  if (it.read) return;
  it.read = true;
  await send("POST", homeApi(S.homeId, "/notifications/read"), { id: it.id });
}
