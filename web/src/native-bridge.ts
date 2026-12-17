/* Bridge between the Dari web app and the native iOS (Capacitor 9) shell.
   Swift injects a frozen `window.__DARI_IOS__` object at document start (main frame, HTTPS only). */
import { getJSON, send } from "./api";

export type NativePerm = "granted" | "denied" | "prompt";

export interface DariIosBridge {
  platform: "ios";
  getPermission: () => Promise<NativePerm>;
  requestPermission: () => Promise<NativePerm>;
  getApnsToken: () => Promise<{ token: string; env: "sandbox" | "production"; deviceName?: string } | null>;
  notify: (payload: { title: string; subtitle?: string; body?: string; url?: string; homeId?: string }) => Promise<boolean>;
  setBadge: (count: number) => Promise<void>;
  openSettings: () => Promise<void>;
  openNativeSettings?: () => Promise<void>;
  logout?: () => Promise<void>;
  haptic?: (style?: "light" | "medium" | "heavy") => void;
}

declare global {
  interface Window {
    __DARI_IOS__?: DariIosBridge;
    __DARI_NATIVE_AUTH__?: string;
    __DARI_OPEN_URL__?: (payload: { url?: string; homeId?: string }) => void;
    __DARI_EARLY_DL__?: { url?: string; homeId?: string } | null;
  }
}

export interface PushStatus {
  configured: boolean;
  devices_count: number;
  unread_total: number;
  bundle_id: string;
}

let lastRegisteredToken = "";

export function isIosNative(): boolean {
  return typeof window !== "undefined" && Boolean(window.__DARI_IOS__);
}

export async function getIosPermission(): Promise<NativePerm> {
  if (!window.__DARI_IOS__) return "denied";
  try {
    return await window.__DARI_IOS__.getPermission();
  } catch {
    return "prompt";
  }
}

export async function requestIosPermission(): Promise<NativePerm> {
  if (!window.__DARI_IOS__) return "denied";
  try {
    const p = await window.__DARI_IOS__.requestPermission();
    if (p === "granted") {
      // Allow a brief beat for didRegisterForRemoteNotificationsWithDeviceToken to fire
      window.setTimeout(() => { void syncIosPushRegistration(true); }, 600);
    }
    return p;
  } catch {
    return "denied";
  }
}

export async function syncIosPushRegistration(force = false): Promise<boolean> {
  if (!window.__DARI_IOS__) return false;
  try {
    const info = await window.__DARI_IOS__.getApnsToken();
    if (!info || !info.token) return false;
    const key = `${info.env}:${info.token}`;
    if (!force && lastRegisteredToken === key) return true;
    const res = await send<{ ok?: boolean }>("POST", "/api/push/register", {
      token: info.token,
      platform: "ios",
      apns_env: info.env || "production",
      device_name: info.deviceName || "iPhone",
    });
    if (res.ok && res.data?.ok) {
      lastRegisteredToken = key;
      return true;
    }
  } catch { /* retry on next focus */ }
  return false;
}

export async function fetchPushStatus(): Promise<PushStatus | null> {
  return await getJSON<PushStatus>("/api/push/status");
}

export interface PushTestResult {
  ok: boolean;
  configured: boolean;
  sent?: number;
  failed?: number;
  detail?: string;
  errors?: string[];
}

export async function triggerPushTest(homeId: string): Promise<PushTestResult | null> {
  const res = await send<PushTestResult>("POST", "/api/push/test", { home_id: homeId });
  return res.data;
}

export function syncNativeBadge(unread: number): void {
  if (!window.__DARI_IOS__) return;
  try {
    void window.__DARI_IOS__.setBadge(Math.max(0, Math.min(999, Math.floor(unread))));
  } catch { /* noop */ }
}

export function notifyIosLocal(payload: { title: string; subtitle?: string; body?: string; url?: string; homeId?: string }): void {
  if (!window.__DARI_IOS__) return;
  try {
    void window.__DARI_IOS__.notify(payload);
  } catch { /* noop */ }
}

export function openIosSettings(): void {
  if (!window.__DARI_IOS__) return;
  try {
    void window.__DARI_IOS__.openSettings();
  } catch { /* noop */ }
}

export function openIosNativeAppSettings(): void {
  if (!window.__DARI_IOS__?.openNativeSettings) return;
  try {
    void window.__DARI_IOS__.openNativeSettings();
  } catch { /* noop */ }
}

export function logoutIosSession(): void {
  if (window.__DARI_IOS__?.logout) {
    try {
      void window.__DARI_IOS__.logout();
      return;
    } catch { /* fallback below */ }
  }
  location.href = "/cdn-cgi/access/logout";
}

export function initNativeBridge(onDeepLink: (homeId: string | null, hash: string) => void): void {
  if (typeof window === "undefined") return;
  if (isIosNative()) {
    document.documentElement.classList.add("is-ios-native");
  }

  const dispatchDeepLink = (payload: { url?: string; homeId?: string } | null | undefined) => {
    if (!payload) return;
    const rawUrl = (payload.url || "").trim();
    const hashIdx = rawUrl.indexOf("#");
    const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : rawUrl.startsWith("#") ? rawUrl : "#notifs";
    onDeepLink(payload.homeId || null, hash);
  };

  const early = window.__DARI_EARLY_DL__;
  window.__DARI_EARLY_DL__ = null;
  window.__DARI_OPEN_URL__ = dispatchDeepLink;
  if (early) {
    queueMicrotask(() => dispatchDeepLink(early));
  }

  window.addEventListener("dari:apns-token", () => {
    void syncIosPushRegistration(true);
  });

  if (isIosNative()) {
    const ensureRegistered = () => {
      void syncIosPushRegistration(false).then((ok) => {
        if (!ok) {
          window.setTimeout(() => { void syncIosPushRegistration(false); }, 1400);
          window.setTimeout(() => { void syncIosPushRegistration(false); }, 4000);
        }
      });
    };
    void getIosPermission().then(async (perm) => {
      if (perm === "granted") {
        ensureRegistered();
      } else if (perm === "prompt") {
        // Automatically prompt once on authenticated launch inside the native iOS app
        // so background APNs push alerts work immediately without hunting in settings.
        let asked = false;
        try { asked = sessionStorage.getItem("dari:ios-push-asked") === "1"; } catch { /* noop */ }
        if (!asked) {
          try { sessionStorage.setItem("dari:ios-push-asked", "1"); } catch { /* noop */ }
          const next = await requestIosPermission();
          if (next === "granted") ensureRegistered();
        }
      }
    });
    // Flush any queued Push tap deep-link both right after boot AND every time the app
    // returns to foreground (in the installed iOS app, getPermission() triggers flushPendingDeepLink()).
    window.setTimeout(() => { void getIosPermission(); }, 350);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        void getIosPermission();
        ensureRegistered();
      }
    });
    window.addEventListener("focus", () => {
      void getIosPermission();
      if (!lastRegisteredToken) ensureRegistered();
    });
  }
}
