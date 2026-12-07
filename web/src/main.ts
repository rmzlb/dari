/* Entry: shell, hash routing (#section[/tab]), live telemetry stream, one mounted page at a time. */
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./style.css";
import { getJSON } from "./api";
import { CamerasPage } from "./cameras";
import { DomotiquePage } from "./domotique";
import { EnergyPage } from "./energy";
import { NetworkPage } from "./network";
import { NotifsPage } from "./notifs";
import { SettingsPage } from "./settings";
import { Shell } from "./shell";
import {
  emit, hasPrimaryAccess, isPrimary, loadCameras, loadHa, loadHomes, loadMembers, loadNotifs, loadPlacements, loadTariffs, loadWeather, S, SECTIONS, subscribe, type Page, type Section,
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

const contextKey = () => `${S.homeId}:${isPrimary()}`;

function mount(section: Section): void {
  page?.unmount();
  S.section = section;
  const root = document.getElementById("page")!;
  root.innerHTML = "";
  page = PAGES[section]();
  mountedFor = contextKey();
  page.mount(root);
  shell.setSection(section);
  if (section === "cameras") loadCameras();
}

function route(): void {
  const want = location.hash.slice(1).split("/")[0] as Section;
  const section = SECTIONS.includes(want) ? want : "energy";
  if (page && section === S.section) return;
  mount(section);
  window.scrollTo(0, 0);
}

let hideTimer: number | null = null;
function disconnect(): void {
  if (!stream) return;
  stream.close();
  stream = null;
}

function connect(): void {
  if (stream || document.hidden) return;
  S.sse = "connecting";
  emit("sse");
  stream = new EventSource("/api/stream");
  stream.addEventListener("telemetry", (ev) => {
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
  stream.onerror = () => {
    S.sse = "reconnecting";
    emit("sse");
  };
}

subscribe((t) => {
  shell.update(t);
  /* Another home, or the home list changed what the current one is: rebuild the page for it. */
  if ((t === "home" || t === "homes") && page && contextKey() !== mountedFor) return mount(S.section);
  page?.update(t);
});

async function start(): Promise<void> {
  const qs = new URLSearchParams(location.search);
  const wantHome = qs.get("home");
  if (wantHome) { S.homeId = wantHome; localStorage.setItem("dari_home", wantHome); }
  await loadHomes();
  shell.update("homes");
  if (!S.homesLoaded || hasPrimaryAccess()) {
    const first = await getJSON<TelemetrySnapshot>("/api/overview");
    if (first) {
      S.snap = first;
      if (first.user_email !== undefined) S.userEmail = first.user_email;
    }
    connect();
  }
  window.addEventListener("hashchange", route);
  route();
  if (S.snap) emit("snap");
  loadHa();
  loadWeather();
  loadTariffs();
  loadMembers();
  loadPlacements();
  loadNotifs();
  window.setInterval(() => { if (!document.hidden) void loadNotifs(); }, 15_000);
  document.addEventListener("visibilitychange", () => {
    if (!hasPrimaryAccess() && S.homesLoaded) return;
    if (document.hidden) {
      if (hideTimer != null) window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => { hideTimer = null; disconnect(); }, 15_000);
    } else {
      if (hideTimer != null) { window.clearTimeout(hideTimer); hideTimer = null; }
      void getJSON<TelemetrySnapshot>("/api/overview").then((d) => {
        if (d) { S.snap = d; emit("snap"); }
      });
      connect();
    }
  });
  const invTok = qs.get("invite");
  if (invTok) void shell.openInvite(invTok);
}

start();
