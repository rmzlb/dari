import type { CapacitorConfig } from "@capacitor/cli";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvLocal(): Record<string, string> {
  const out: Record<string, string> = {};
  const p = resolve(process.cwd(), ".env.local");
  if (!existsSync(p)) return out;
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[k] = v;
  }
  return out;
}

const local = loadEnvLocal();
const env = (key: string, fallback: string) => process.env[key] || local[key] || fallback;

const appId = env("DARI_APP_ID", "org.dari.app");
const appName = env("DARI_APP_NAME", "Dari");

// Public App Store builds NEVER bake a personal server URL into capacitor.config.json:
// DariServerStore + DariBridgeViewController bind the user's chosen server dynamically at runtime.
const config: CapacitorConfig = {
  appId,
  appName,
  webDir: "www",
  backgroundColor: "#0c0c0d",
  server: {
    allowNavigation: ["*.cloudflareaccess.com", "challenges.cloudflare.com", "*.cloudflare.com"],
  },
  ios: {
    contentInset: "never",
    backgroundColor: "#0c0c0d",
    allowsLinkPreview: false,
    preferredContentMode: "mobile",
    scrollEnabled: true,
  },
  plugins: {
    SystemBars: {
      style: "DARK",
    },
  },
};

export default config;
