# Maison Telemetry

Dashboard temps réel (énergie Enphase + réseau Freebox Pop + alertes lissées sur habitudes) conçu dans le style **Braun ET66 Instrument**.

## Stack
- **Backend** : 100 % Rust (`axum`, `tokio`, `reqwest`, `rusqlite` SQLite WAL, SSE `/api/stream`)
- **Frontend** : Bun + Vite + TypeScript + Apache ECharts
- **Réseau** : WireGuard (`wg-freebox`, route strictement `192.168.1.0/24`) + Cloudflare Tunnel + Cloudflare Access (email OTP)

## Build & Deploy
```bash
cd web && bun install && bun run build
cd .. && cargo build --release
sudo systemctl restart maison-telemetry.service
```
