<p align="left">
  <img src="./assets/dari-banner.svg" alt="Dari — Ma Maison" width="280" />
</p>

# Dari (داري — *Ma Maison*)

Self-hosted, ultra-lightweight multi-home energy, network security, local camera & domotics platform — built in **100% Rust (`Axum` + `SQLite WAL` + SSE)** + **Bun / Vite / TypeScript / ECharts**, with a **Braun ET66 × Linear × Ora-ïto** design language and an emblem inspired by 15th-century Nasrid/Alhambra geometric proportion (*Rub el Hizb* courtyard geometry).

## Highlights
- **Multi-Homes (Organizations) & RBAC (`owner` / `admin` / `member`)** — Linear-style home switcher, strict per-home data isolation, optional Cloudflare Zero Trust Access OTP sync.
- **Zero-Touch Built-in Home Assistant Hub (2,500+ Drivers)** — Connect Blink, Nest, Daikin, MELCloud, Overkiz/Atlantic, Tuya, Philips Hue, Nuki, Shelly, Tapo, Reolink directly inside Dari's native UI via Config Flow (no separate HA account or token copy-paste), isolated per home.
- **Real-Time Solar & Energy (Enphase IQ Gateway / Envoy D8)** — Community-safe `sessionId` cookie auth + single `/ivp/meters/readings` polling (adaptive 12s live / 60s idle), 30-day seasonal habit baseline & smoothed anti-spam anomaly detection.
- **Historical Backfill** — Drag-and-drop **Enphase Enlighten 15-min CSV** importer + **Enedis Linky (MyElectricalData)** API importer, with `1H / 24H / 7J / 30J / TOUT` charts and 7d×24h heatmap.
- **Automatic Open Data Electricity Tariffs (France)** — Live sync from official **CRE / data.gouv.fr** TRV grids (`GEG / GreenAlp / EDF`, Base & HP/HC, 3–36 kVA).
- **Local Weather & Solar Irradiance** — Live **Open-Meteo (Météo-France AROME 1.5 km)** per home with automatic city geocoding.
- **Network & Intruder Audit (Freebox OS)** — Wi-Fi 2.4/5 GHz RSSI & traffic, Ethernet switch ports, DMZ/port-forward audit, presence timeline & MAC trust management.
- **100% Local Camera Relay (`go2rtc`)** — Direct LAN RTSP / Tapo / ONVIF / MJPEG / MP4 streaming proxied through Rust (zero cloud, zero open ports) + LAN port auto-scanner.

## Quickstart (Docker)
```bash
cp config.example.json data/config.json
docker compose up -d --build
# Open http://127.0.0.1:8789
```

## Development (Local)
```bash
# Frontend (Bun + Vite)
cd web && bun install && bun run build

# Backend (Rust)
cargo run --release
```

## Import GEG par période de relève

Dans la vue Énergie du logement, importez le CSV avec les colonnes `Date de relève début;Date de relève fin;Consommation période (kWh)`.

`GET /api/homes/{id}/energy/geg-periods` renvoie les relevés du logement. Pour envoyer des relevés, utilisez `POST` sur la même URL avec `Content-Type: application/json` et les droits propriétaire ou admin du logement. La requête accepte le CSV dans le champ `csv` ou un tableau `periods` comme dans cet exemple.

```json
{
  "periods": [
    { "start_date": "2026-01-28", "end_date": "2026-02-28", "consumption_kwh": 420 }
  ]
}
```

Le réimport d'une période avec les mêmes bornes met son total à jour. Des périodes qui se chevauchent sont refusées. Pour préparer le JSON depuis un export GEG, utilisez les champs `StartIndexDate`, `EndIndexDate` et `Consumption` en kWh.

## Configuration (`$MAISON_DATA_DIR/config.json`)
See `config.example.json`. Never commit real tokens or private keys.
