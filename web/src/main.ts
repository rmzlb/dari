/* Entry: shell, hash routing (#section[/tab]), resilient SSE stream, one mounted page at a time. */
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./style.css";
import { getJSON } from "./api";
import { CamerasPage } from "./cameras";
import { DomotiquePage } from "./domotique";
import { EnergyPage } from "./energy";
import { initNativeBridge } from "./native-bridge";
import { NetworkPage } from "./network";
import { NotifsPage } from "./notifs";
import { initPullToRefresh } from "./pull-refresh";
import { SettingsPage } from "./settings";
import { Shell } from "./shell";
import {
  emit, hasPrimaryAccess, isPrimary, loadCameras, loadHa, loadHomes, loadMembers, loadNotifs, loadPlacements, loadTariffs, loadWeather, S, SECTIONS, subscribe, switchHome, type Page, type Section,
} from "./store";
import type { TelemetrySnapshot } from "./types";

const PAGES: Record<Section, () => Page> = {
  energy: () => new EnergyPage(),
  network: () => new NetworkPage(),
  cameras: () => new CamerasPage(),
  domotique: () => new DomotiquePage(),
  notifs: () => new NotifsPage(),
  settings: () => new SettingsPage(),
};

const shell = new Shell(document.getElementById("app")!);
let page: Page | null = null;
let mountedFor = "";
let stream: EventSource | null = null;
let retryTimer: number | null = null;
let hideTimer: number | null = null;

const contextKey = () => `${S.homeId}:${isPrimary()}`;

function mount(section: Section): void {
  try { page?.unmount(); } catch (e) { console.error("unmount error:", e); }
  page = null;
  S.section = section;
  const root = document.getElementById("page")!;
  root.innerHTML = "";
  try {
    page = PAGES[section]();
    mountedFor = contextKey();
    page.mount(root);
  } catch (e) {
    console.error("mount error:", section, e);
    root.innerHTML = `<div class="page"><div class="zone"><span class="cap">Erreur d’affichage</span><p class="s" style="margin-top:8px">Rechargez la page ou changez d’onglet.</p></div></div>`;
  }
  shell.setSection(section);
  if (section === "cameras") void loadCameras();
}

function route(): void {
  const want = location.hash.slice(1).split("?")[0].split("/")[0] as Section;
  const section = SECTIONS.includes(want) ? want : "energy";
  if (page && section === S.section) {
    try { page.onRoute?.(); } catch (e) { console.error("onRoute error:", e); }
    return;
  }
  mount(section);
  window.scrollTo(0, 0);
}

function disconnect(): void {
  if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
  if (!stream) return;
  stream.close();
  stream = null;
}

function connect(): void {
  if (stream || document.hidden) return;
  if (retryTimer != null) { window.clearTimeout(retryTimer); retryTimer = null; }
  S.sse = "connecting";
  emit("sse");
  const es = new EventSource("/api/stream");
  stream = es;
  es.addEventListener("telemetry", (ev) => {
    let snap: TelemetrySnapshot;
    try {
      snap = JSON.parse((ev as MessageEvent<string>).data) as TelemetrySnapshot;
    } catch {
      return;
    }
    S.snap = snap;
    if (snap.user_email !== undefined) S.userEmail = snap.user_email;
    if (S.sse !== "live") {
      S.sse = "live";
      emit("sse");
    }
    emit("snap");
  });
  es.onerror = () => {
    // Close cleanly and backoff 5s instead of letting the browser hammer /api/stream
    if (stream === es) {
      es.close();
      stream = null;
    }
    S.sse = "reconnecting";
    emit("sse");
    if (!document.hidden && retryTimer == null) {
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!document.hidden && (!S.homesLoaded || hasPrimaryAccess())) connect();
      }, 5_000);
    }
  };
}

subscribe((t) => {
  try { shell.update(t); } catch (e) { console.error("shell update:", e); }
  if ((t === "home" || t === "homes") && page && contextKey() !== mountedFor) {
    mount(S.section);
    return;
  }
  try { page?.update(t); } catch (e) { console.error("page update:", e); }
});

// Always close SSE & active page sockets immediately on refresh/navigation
window.addEventListener("pagehide", () => {
  disconnect();
  try { page?.unmount(); } catch {}
});

async function refreshAll(): Promise<void> {
  const tasks: Promise<unknown>[] = [
    loadHomes(),
    loadHa(),
    loadNotifs(),
    loadWeather(),
    loadPlacements(),
  ];
  if (!S.homesLoaded || hasPrimaryAccess()) {
    tasks.push(
      getJSON<TelemetrySnapshot>("/api/overview").then((d) => {
        if (d) {
          S.snap = d;
          if (d.user_email !== undefined) S.userEmail = d.user_email;
          emit("snap");
        }
      }),
      loadCameras(),
    );
    connect();
  }
  if (page?.onRefresh) tasks.push(Promise.resolve(page.onRefresh()));
  await Promise.all(tasks);
}

async function start(): Promise<void> {
  const qs = new URLSearchParams(location.search);
  const wantHome = qs.get("home");
  if (wantHome) {
    S.homeId = wantHome;
    localStorage.setItem("maison_home_id", wantHome);
  }
  // Register routing IMMEDIATELY so links and refresh NEVER deadlock on slow API calls
  window.addEventListener("hashchange", route);
  window.addEventListener("popstate", route);
  initNativeBridge((homeId, hash) => {
    const targetHash = hash ? (hash.startsWith("#") ? hash : `#${hash}`) : "";
    if (targetHash && location.hash !== targetHash) {
      location.hash = targetHash;
    }
    if (homeId && homeId !== S.homeId) {
      // Update section BEFORE switching home so the home subscriber never remounts "#energy" first.
      const want = targetHash.slice(1).split("?")[0].split("/")[0] as Section;
      if (SECTIONS.includes(want)) S.section = want;
      switchHome(homeId);
    }
    if (targetHash) route();
  });
  initPullToRefresh(refreshAll);
  route();

  await loadHomes();
  shell.update("homes");
  if (!S.homesLoaded || hasPrimaryAccess()) {
    const first = await getJSON<TelemetrySnapshot>("/api/overview");
    if (first) {
      S.snap = first;
      if (first.user_email !== undefined) S.userEmail = first.user_email;
      emit("snap");
    }
    connect();
  }
  void loadHa();
  void loadWeather();
  void loadTariffs();
  void loadMembers();
  void loadPlacements();
  void loadNotifs();

  window.setInterval(() => { if (!document.hidden) void loadNotifs(); }, 15_000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (hideTimer != null) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => { hideTimer = null; disconnect(); }, 15_000);
      return;
    }
    if (hideTimer != null) { window.clearTimeout(hideTimer); hideTimer = null; }
    if (!S.homesLoaded) void loadHomes();
    void loadHa();
    void loadNotifs();
    if (!S.homesLoaded || hasPrimaryAccess()) {
      void getJSON<TelemetrySnapshot>("/api/overview").then((d) => {
        if (d) { S.snap = d; emit("snap"); }
      });
      connect();
    }
  });
  const invTok = qs.get("invite");
  if (invTok) void shell.openInvite(invTok);
}

void start();
