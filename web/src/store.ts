/* App state shared by the shell and the pages, with a tiny topic bus. */
import { getJSON, homeApi } from "./api";
import { isIosNative, notifyIosLocal, syncNativeBadge } from "./native-bridge";
import type {
  AccessEmailsResponse, CamerasOverview, CreTariffCatalog, HaOverview, HomeMember, HomePublic, NotificationsResponse, Placement, TelemetrySnapshot, WeatherData,
} from "./types";

export type Section = "energy" | "network" | "cameras" | "domotique" | "notifs" | "settings";
export const SECTIONS: Section[] = ["energy", "network", "cameras", "domotique", "notifs", "settings"];
export type Topic = "snap" | "sse" | "homes" | "home" | "ha" | "weather" | "members" | "cameras" | "access" | "tariffs" | "query" | "placements" | "notifs";

export const S = {
  section: "energy" as Section,
  snap: null as TelemetrySnapshot | null,
  sse: "idle" as "idle" | "connecting" | "live" | "reconnecting",
  userEmail: null as string | null,
  homes: [] as HomePublic[],
  homesLoaded: false,
  homeId: localStorage.getItem("maison_home_id") || "bulle",
  ha: {} as Record<string, HaOverview>,
  haPending: {} as Record<string, boolean>,
  weather: {} as Record<string, WeatherData>,
  members: [] as HomeMember[],
  cameras: null as CamerasOverview | null,
  access: null as AccessEmailsResponse | null,
  accessError: null as string | null,
  tariffs: null as CreTariffCatalog | null,
  /** Device search handed from ⌘K to the network page. */
  netQuery: "",
  /** Where devices sit on the plan of the active home, and who they belong to. */
  placements: [] as Placement[],
  notifs: {} as Record<string, NotificationsResponse>,
  lastNotifId: {} as Record<string, number>,
};

const listeners = new Set<(t: Topic) => void>();
export function subscribe(fn: (t: Topic) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function emit(t: Topic): void {
  listeners.forEach((fn) => fn(t));
}

export function activeHome(): HomePublic | null {
  return S.homes.find((h) => h.id === S.homeId) ?? null;
}
/** Bulle owns the Enphase/Freebox telemetry. Other homes never display it. */
export function isPrimary(): boolean {
  const h = activeHome();
  return h ? h.is_primary : S.homeId === "bulle" && !S.homesLoaded;
}
export function hasPrimaryAccess(): boolean {
  return S.homes.some((h) => h.is_primary);
}
export function activeHa(): HaOverview | null {
  return S.ha[S.homeId] ?? null;
}
export function activeNotifs(): NotificationsResponse | null {
  return S.notifs[S.homeId] ?? null;
}
export function role(): string {
  return activeHome()?.my_role ?? "member";
}
export function canManage(): boolean {
  return ["owner", "admin"].includes(role());
}
export function canManagePrimary(): boolean {
  const p = S.homes.find((h) => h.is_primary);
  return !!p && ["owner", "admin"].includes(p.my_role);
}
export function activeWeather(): WeatherData | null {
  return S.weather[S.homeId] ?? (isPrimary() ? S.snap?.weather ?? null : null);
}

export async function loadHomes(): Promise<void> {
  const list = await getJSON<HomePublic[]>("/api/homes");
  if (!list) return;
  S.homes = list;
  S.homesLoaded = true;
  if (list.length && !list.some((h) => h.id === S.homeId)) {
    S.homeId = list[0].id;
    localStorage.setItem("maison_home_id", S.homeId);
  }
  emit("homes");
}

const haInFlight = new Map<string, Promise<void>>();

export async function loadHa(id = S.homeId): Promise<void> {
  const existing = haInFlight.get(id);
  if (existing) return existing;
  S.haPending[id] = true;
  const run = (async () => {
    try {
      let r = await getJSON<HaOverview>(homeApi(id, "/ha"));
      if (!r && !S.ha[id]) {
        await new Promise((res) => window.setTimeout(res, 1800));
        r = await getJSON<HaOverview>(homeApi(id, "/ha"));
      }
      if (r && typeof r.configured === "boolean") {
        S.ha[id] = r;
        emit("ha");
      }
    } finally {
      S.haPending[id] = false;
      haInFlight.delete(id);
    }
  })();
  haInFlight.set(id, run);
  return run;
}

export async function loadWeather(id = S.homeId): Promise<void> {
  const r = await getJSON<WeatherData>(homeApi(id, "/weather"));
  if (r && r.city) {
    S.weather[id] = r;
    emit("weather");
  }
}

export async function loadMembers(id = S.homeId): Promise<void> {
  const r = await getJSON<HomeMember[]>(homeApi(id, "/members"));
  if (Array.isArray(r)) {
    S.members = r;
    emit("members");
  }
}

export async function loadCameras(): Promise<void> {
  if (!hasPrimaryAccess()) return;
  const r = await getJSON<CamerasOverview>("/api/cameras");
  if (r) {
    S.cameras = r;
    emit("cameras");
  }
}

export async function loadAccess(): Promise<void> {
  if (!canManagePrimary()) return;
  const r = await getJSON<AccessEmailsResponse>("/api/access/emails");
  S.access = r;
  S.accessError = r ? null : "Liste Cloudflare Access illisible.";
  emit("access");
}

export async function loadTariffs(): Promise<void> {
  const r = await getJSON<CreTariffCatalog>("/api/tariffs/cre");
  if (r) {
    S.tariffs = r;
    emit("tariffs");
  }
}

export async function loadPlacements(id = S.homeId): Promise<void> {
  const r = await getJSON<Placement[]>(homeApi(id, "/placements"));
  if (Array.isArray(r) && id === S.homeId) {
    S.placements = r;
    emit("placements");
  }
}


export async function loadNotifs(id = S.homeId): Promise<void> {
  const r = await getJSON<NotificationsResponse>(homeApi(id, "/notifications"));
  if (!r || !Array.isArray(r.items)) return;
  const prevMax = S.lastNotifId[id];
  const top = r.items[0];
  if (top) {
    if (prevMax != null && top.id > prevMax && !top.read) {
      const hName = S.homes.find((h) => h.id === id)?.name ?? id;
      const targetUrl = top.category === "camera" ? `#cameras?event=${top.id}` : "#notifs";
      if (isIosNative()) {
        notifyIosLocal({
          title: top.title,
          subtitle: hName,
          body: top.detail || "Nouvel événement",
          url: targetUrl,
          homeId: id,
        });
      } else if (typeof Notification !== "undefined" && Notification.permission === "granted" && localStorage.getItem("dari_browser_notifs") === "1") {
        const n = new Notification(`Dari · ${hName} — ${top.title}`, { body: top.detail });
        n.onclick = () => { window.focus(); location.hash = targetUrl; };
      }
    }
    S.lastNotifId[id] = top.id;
  } else if (prevMax == null) {
    S.lastNotifId[id] = 0;
  }
  S.notifs[id] = r;
  if (id === S.homeId) syncNativeBadge(r.unread_count ?? 0);
  emit("notifs");
}

export function switchHome(id: string): void {
  if (id === S.homeId) return;
  S.homeId = id;
  S.members = [];
  S.placements = [];
  localStorage.setItem("maison_home_id", id);
  emit("home");
  loadMembers(id);
  loadHa(id);
  loadWeather(id);
  loadPlacements(id);
  loadNotifs(id);
}

export interface Page {
  mount(root: HTMLElement): void;
  update(t: Topic): void;
  unmount(): void;
  onRoute?(): void;
  onRefresh?(): Promise<void> | void;
}
