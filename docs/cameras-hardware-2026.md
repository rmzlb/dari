# Recherche Caméras Extérieures 2026 — Dari + Home Assistant + Frigate

_Mise à jour vérifiée : décembre 2026 · Écosystème retenu : **Reolink** (100 % local, double flux `main` + `sub`, `RTSP` / `ONVIF` ouverts, 0 abonnement, `%` batterie exposé dans Home Assistant & Dari)._

> [!NOTE]
> **Rappel gamme 2026** : la `Reolink CX410` (2023) a été **arrêtée / remplacée** (d’où son absence de stock sur Amazon.fr ; aussi vendue sous `P320X` / `W320X` en Europe). Les modèles actifs ci-dessous la remplacent.

---

## 🎯 Duo recommandé pour une maison

| Emplacement | Modèle retenu | Note | Budget approx. |
|---|---|---|---|
| **Côté RJ45 (PoE)** | **Reolink CX820** *(turret 4K · ColorX F1.0)* | **10/10** | ~130–160 € |
| **Côté prise secteur + Wi-Fi** | **Reolink E1 Outdoor CX** ou **Lumus Pro** *(ColorX)* | **9/10** | ~100–140 € |
| **Côté 100 % sans fil (solaire)** | **Reolink Altas** *(ou **Altas PT Ultra**)* + **Solar Panel 3 (12 W)** + **Home Hub** | **9.5/10** | ~260–390 € *(1 hub = jusqu’à 8 caméras)* |

---

## 🔌 Caméras alimentées (PoE / Secteur · Frigate 24h/24 natif, sans hub)

| Modèle | Alim / Réseau | Définition & Nuit | Flux / Protocoles | Prix FR | Note | Liens d’achat FR |
|---|---|---|---|---|---|---|
| **Reolink CX820** *(turret)* | PoE (1 câble RJ45) | **4K (8 MP) · ColorX F1.0** couleur de nuit | Double flux `RTSP` / `ONVIF` (`sub` H.264 + `main` 4K, firmware VBR amélioré pour Frigate) | ~130–160 € | **10/10** | [Reolink FR](https://reolink.com/fr/product/cx820/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+CX820) |
| **Reolink CX410C** *(hybride)* | PoE | **2K (4 MP) · ColorX + IR** *(double mode nuit)* | Double flux H.264 `RTSP` / `ONVIF` | ~95–115 € | **9.5/10** | [Reolink FR](https://reolink.com/fr/product/cx410c/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+CX410C) |
| **Reolink CX810** *(bullet)* | PoE | **4K (8 MP) · ColorX F1.0** | Double flux `RTSP` / `ONVIF` (`sub` H.264 + `main` H.265) | ~100–130 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/cx810/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+CX810) |
| **Reolink E1 Outdoor CX** | Secteur 12 V + Wi-Fi (+ RJ45) | **2K · ColorX** · motorisée PTZ | Double flux `RTSP` / `ONVIF` | ~110–130 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/e1-outdoor-cx/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+E1+Outdoor+CX) |
| **Reolink Lumus Pro** | Secteur + Wi-Fi 6 | **4K · ColorX** compacte | `RTSP` / `ONVIF` | ~90–110 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/lumus-pro/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Lumus+Pro) |
| **Reolink RLC-810WA** | Secteur 12 V + Wi-Fi 6 + RJ45 | **4K · IR 30 m** | Double flux `RTSP` / `ONVIF` | ~100–120 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/rlc-810wa/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+RLC-810WA) |
| **Reolink RLC-520A** *(dôme budget)* | PoE | **5 MP · IR 30 m** | Double flux **H.264** `RTSP` / `ONVIF` | ~60–70 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/rlc-520a/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+RLC-520A) |
| **Reolink Duo 2 / Duo 3 PoE** *(180°)* | PoE | **4K / 16 MP · 180°** panoramique | Double flux `RTSP` / `ONVIF` | ~140–200 € | **9.5/10** | [Duo 2 FR](https://reolink.com/fr/product/duo-2-poe/) · [Duo 3 FR](https://reolink.com/fr/product/duo-3-poe/) |
| **Reolink TrackMix** *(zoom auto ×6)* | PoE ou Wi-Fi 12 V | **4K + téléobjectif** suivi auto | Double flux `RTSP` / `ONVIF` | ~160–200 € | **9.5/10** | [PoE FR](https://reolink.com/fr/product/trackmix-poe/) · [Wi-Fi FR](https://reolink.com/fr/product/trackmix-wifi/) |

**URLs RTSP Reolink** (à coller dans Dari → `#cameras → + Ajouter un flux local`) :
- Main : `rtsp://user:mdp@IP:554/h264Preview_01_main`
- Sub (détection IA Frigate) : `rtsp://user:mdp@IP:554/h264Preview_01_sub`

**Accessoires PoE** :
- 1 caméra : injecteur Gigabit **TP-Link TL-PoE150S** (~15–20 €) — [Amazon.fr](https://www.amazon.fr/s?k=TP-Link+TL-PoE150S)
- 2–4 caméras : switch PoE 5 ports **TP-Link TL-SG1005P** (~35–40 €) — [Amazon.fr](https://www.amazon.fr/s?k=TP-Link+TL-SG1005P)

---

## ☀️ Caméras 100 % sans fil solaire (passent l’hiver gris en mode PIR)

> [!IMPORTANT]
> **Règle physique hiver (climat tempéré / montagne)** :
> - **Mode événements PIR + réveil Dari 45 s** (~4–8 Wh/j) → **100 % autonome toute l’année** avec `20 000 mAh` (72 Wh) + panneau **12 W** orienté plein Sud (même 30 jours gris d’affilée).
> - **Streaming RTSP 24h/24 continu** (~100–145 Wh/j) → impossible avec un petit panneau 6–12 W en hiver (utiliser du filaire/PoE).
> - **Sous 0 °C** : les caméras lithium continuent de filmer mais mettent la recharge en pause jusqu’au retour au-dessus de 0 °C.

| Produit | Détails clés | Prix FR | Note | Liens d’achat FR |
|---|---|---|---|---|
| **Reolink Altas** *(fixe)* | **2K · ColorX F1.0** · **20 000 mAh** · pré-record 10 s · Wi-Fi 6 | ~129 € | **9.5/10** | [Reolink FR](https://reolink.com/fr/product/altas/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Altas) |
| **Reolink Altas PT Ultra** *(360°)* | **4K · ColorX F1.0** · PTZ 360° · **20 000 mAh** · pré-record 10 s · Wi-Fi 6 | ~170–200 € | **9.5/10** | [Reolink FR](https://reolink.com/fr/product/altas-pt-ultra/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Altas+PT+Ultra) |
| **Reolink Argus 4 Pro** *(180°)* | **4K 180° double objectif · ColorX** · Wi-Fi 6 | ~170–220 € | **9/10** | [Reolink FR](https://reolink.com/fr/product/argus-4-pro/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Argus+4+Pro) |
| **Reolink Solar Panel 3 (12 W)** | USB-C, câble 4 m — **2× plus puissant que le 6 W** pour l’hiver gris | ~30–54 € | **10/10** | [Reolink FR](https://reolink.com/fr/product/reolink-solar-panel-3/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Solar+Panel+3+12W) |
| **Reolink Home Hub** | **Indispensable (1 seul pour 8 caméras)** : expose `RTSP` / `ONVIF` local + `%` batterie dans HA/Dari | ~99–140 € | **10/10** | [Reolink FR](https://reolink.com/fr/product/reolink-home-hub/) · [Amazon.fr](https://www.amazon.fr/s?k=Reolink+Home+Hub) |

**Bonus Nest Cam actuelle (si tu veux la garder sans la recharger)** :
- Panneau solaire Wasserstein « Made for Google Nest » (~55–65 €) — [Amazon.fr](https://www.amazon.fr/s?k=Wasserstein+panneau+solaire+Google+Nest+Cam+batterie)
- Câble secteur étanche officiel Nest (~35 €, débloque détection longue portée + son + 24h/24) — [Amazon.fr](https://www.amazon.fr/s?k=cable+alimentation+etanche+Google+Nest+Cam+batterie)

_À éviter pour les prochains achats : Google Nest, Blink, Ring (`4/10` — cloud fermé, pas de RTSP local, `%` batterie caché sur Nest)._
