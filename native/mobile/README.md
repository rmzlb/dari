# Dari Mobile (Capacitor 9 · iOS)

Native iOS shell for **Dari** using Capacitor 9 (Swift Package Manager, zero CocoaPods), an origin-locked `WKScriptMessageHandler` bridge, and a `UNNotificationServiceExtension` (`DariNotificationService`) for Rich Push camera snapshots on the iPhone lock screen and Apple Watch.

## Quick start

```bash
cp .env.example .env.local
# Edit .env.local with your server URL, Bundle ID, and Apple Development Team ID
pnpm install
pnpm ios:build     # Simulator build verification
pnpm ios:install   # Sign & install onto a plugged-in iPhone
pnpm ios:archive   # Build signed Release .xcarchive (TestFlight / App Store)
```

## Enabling APNs Killed-App Rich Push

1. In [Apple Developer Portal](https://developer.apple.com/account/resources/authkeys/list), create a key with **Apple Push Notifications service (APNs)** enabled and download `AuthKey_<KEY_ID>.p8`.
2. Ensure your explicit App ID (`DARI_APP_ID`) has **Push Notifications** enabled, then set `DARI_ENABLE_APNS_ENTITLEMENT=1` in `.env.local` and rebuild (`pnpm ios:install`).
3. On your Dari backend (`config.json`), set:
   - `public_base_url`: your HTTPS Dari URL
   - `apns_key_path`: path to `AuthKey_<KEY_ID>.p8` (`chmod 600`)
   - `apns_key_id`: 10-character Apple Key ID
   - `apns_team_id`: 10-character Apple Team ID
   - `apns_bundle_id`: matches `DARI_APP_ID`
4. If Dari sits behind Cloudflare Access, add a **Bypass** policy scoped strictly to `/api/push-media/*` (each media token is HMAC-SHA256 signed with a 10-minute TTL).
