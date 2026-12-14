import type { CapacitorConfig } from "@capacitor/cli";
import fs from "node:fs";
import path from "node:path";

function loadLocalEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return out;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!(key in process.env)) out[key] = val;
  }
  return out;
}

const localEnv = loadLocalEnv();
const env = (k: string, fallback = "") => (process.env[k] ?? localEnv[k] ?? fallback).trim();

const appId = env("DARI_APP_ID", "org.dari.app");
const appName = env("DARI_APP_NAME", "Dari");
const serverUrl = env("DARI_SERVER_URL", "https://dari.example.com").replace(/\/+$/, "");
const serverHost = (() => {
  try { return new URL(serverUrl).hostname; } catch { return "dari.example.com"; }
})();
const extraHosts = env("DARI_ALLOW_HOSTS", "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const config: CapacitorConfig = {
  appId,
  appName,
  webDir: "www",
  server: {
    url: serverUrl,
    cleartext: false,
    allowNavigation: Array.from(new Set([serverHost, ...extraHosts])),
  },
  ios: {
    contentInset: "never",
    backgroundColor: "#0c0c0d",
    preferredContentMode: "mobile",
    allowsLinkPreview: false,
    limitsNavigationsToAppBoundDomains: false,
  },
};

export default config;
