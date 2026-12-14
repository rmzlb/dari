/* Dedicated Notifications center (#notifs): per-home AI camera events (Nest/Blink/Reolink),
   LAN security alerts, energy events, plus optional native browser/OS push alerts. */
import { homeApi, send } from "./api";
import { eventCamName } from "./cam-ui";
import {
  fetchPushStatus, getIosPermission, isIosNative, notifyIosLocal, openIosSettings, requestIosPermission, syncIosPushRegistration, triggerPushTest, type NativePerm, type PushStatus,
} from "./native-bridge";
import { activeHa, activeHome, activeNotifs, loadNotifs, S, type Page, type Topic } from "./store";
import type { NotificationItem } from "./types";
import { esc, ic } from "./ui";

type Cat = "all" | "camera" | "network" | "energy";
const CATS: [Cat, string][] = [
  ["all", "Toutes"],
  ["camera", "Caméras IA"],
  ["network", "Réseau"],
  ["energy", "Énergie"],
];

function relTime(ts: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  const d = new Date(ts * 1000);
  const hhmm = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  if (diff < 60) return `à l’instant · ${hhmm}`;
  if (diff < 3600) return `il y a ${Math.floor(diff / 60)} min · ${hhmm}`;
  if (diff < 86400) return `il y a ${Math.floor(diff / 3600)} h · ${hhmm}`;
  return `${d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" })} · ${hhmm}`;
}

function catIcon(cat: string): string {
  if (cat === "camera") return ic("cam", 15);
  if (cat === "network") return ic("wifi", 15);
  return ic("zap", 15);
}

function catHref(cat: string): string {
  if (cat === "camera") return "#cameras";
  if (cat === "network") return "#network";
  return "#energy";
}

export class NotifsPage implements Page {
  private root!: HTMLElement;
  private cat: Cat = "all";
  private iosPerm: NativePerm | null = null;
  private pushStatus: PushStatus | null = null;
  private pushMsg = "";

  mount(root: HTMLElement): void {
    this.root = root;
    const h = activeHome();
    root.innerHTML = `<div class="page">
      <div class="dm-hd">
        <div>
          <h1 class="dm-h1" data-b="title">Notifications · ${esc(h?.name ?? "Maison")}</h1>
          <p class="dm-lead" data-b="sub">Événements IA caméras, sécurité réseau et alertes isolés sur ${esc(h?.name ?? "cette maison")}.</p>
        </div>
        <div class="dm-hd-acts">
          <button type="button" class="btn sm" data-act="os-push" data-b="os-btn"></button>
          <button type="button" class="btn sm" data-act="push-test" data-b="test-btn" hidden>Tester une notif</button>
          <button type="button" class="btn sm" data-act="ios-settings" data-b="ios-set-btn" hidden>Réglages iOS</button>
          <button type="button" class="btn sm" data-act="read-all">Tout marquer lu</button>
          <button type="button" class="btn sm" data-act="refresh">${ic("refresh", 13)} Actualiser</button>
        </div>
      </div>
      <p class="nf-push-msg" data-b="push-msg" hidden></p>
      <div class="dm-pills" data-b="pills">
        ${CATS.map(([k, lbl]) => `<button type="button" class="dm-pill${this.cat === k ? " on" : ""}" data-ncat="${k}">${lbl}</button>`).join("")}
      </div>
      <div class="zone nf-list" data-b="list"></div>
      <dialog class="wz nf-lb" data-b="lb" aria-label="Aperçu événement">
        <div class="nf-lb-hd"><b data-b="lb-title"></b><button type="button" class="ibtn" data-act="lb-close" aria-label="Fermer">${ic("x", 15)}</button></div>
        <div data-b="lb-media"></div>
        <small class="nf-lb-sub" data-b="lb-sub"></small>
      </dialog>
    </div>`;
    root.addEventListener("click", this.onClick);
    void loadNotifs();
    void this.refreshNativeState();
    this.render();
  }

  private async refreshNativeState(): Promise<void> {
    if (isIosNative()) {
      this.iosPerm = await getIosPermission();
      if (this.iosPerm === "granted") await syncIosPushRegistration(false);
    }
    this.pushStatus = await fetchPushStatus();
    this.renderOsBtn();
  }

  update(t: Topic): void {
    if (t === "notifs" || t === "homes" || t === "ha") this.render();
  }

  unmount(): void {
    this.root.removeEventListener("click", this.onClick);
  }

  private renderOsBtn(): void {
    const btn = this.root.querySelector<HTMLButtonElement>('[data-b="os-btn"]');
    const testBtn = this.root.querySelector<HTMLButtonElement>('[data-b="test-btn"]');
    const setBtn = this.root.querySelector<HTMLButtonElement>('[data-b="ios-set-btn"]');
    const msgEl = this.root.querySelector<HTMLElement>('[data-b="push-msg"]');
    if (msgEl) {
      msgEl.hidden = !this.pushMsg;
      msgEl.textContent = this.pushMsg;
    }
    if (!btn) return;
    if (isIosNative()) {
      btn.hidden = false;
      const perm = this.iosPerm ?? "prompt";
      if (perm === "granted") {
        const apnsLive = Boolean(this.pushStatus?.configured && (this.pushStatus?.devices_count ?? 0) > 0);
        btn.classList.add("pri");
        btn.innerHTML = `${ic("bell", 13)} ${apnsLive ? "Push iPhone APNs actif" : "Alertes iPhone actives"}`;
        if (testBtn) testBtn.hidden = false;
        if (setBtn) setBtn.hidden = false;
      } else if (perm === "denied") {
        btn.classList.remove("pri");
        btn.innerHTML = `${ic("bell", 13)} Alertes iPhone coupées`;
        if (testBtn) testBtn.hidden = true;
        if (setBtn) setBtn.hidden = false;
      } else {
        btn.classList.add("pri");
        btn.innerHTML = `${ic("bell", 13)} Activer alertes iPhone`;
        if (testBtn) testBtn.hidden = true;
        if (setBtn) setBtn.hidden = true;
      }
      return;
    }
    if (setBtn) setBtn.hidden = true;
    if (testBtn) {
      testBtn.hidden = !(this.pushStatus?.configured && (this.pushStatus?.devices_count ?? 0) > 0);
    }
    if (typeof Notification === "undefined") {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    const enabled = localStorage.getItem("dari_browser_notifs") === "1" && Notification.permission === "granted";
    btn.classList.toggle("pri", enabled);
    btn.innerHTML = `${ic("bell", 13)} ${enabled ? "Alertes navigateur actives" : "Activer alertes navigateur"}`;
  }

  private render(): void {
    this.renderOsBtn();
    const data = activeNotifs();
    const h = activeHome();
    const title = this.root.querySelector('[data-b="title"]');
    if (title && h) title.textContent = `Notifications · ${h.name}`;
    const sub = this.root.querySelector('[data-b="sub"]');
    const listEl = this.root.querySelector('[data-b="list"]');
    if (!listEl) return;

    const all = data?.items ?? [];
    const unread = data?.unread_count ?? 0;
    if (sub) {
      sub.textContent = unread > 0
        ? `${unread} non lue${unread > 1 ? "s" : ""} · flux temps réel isolé sur ${h?.name ?? "cette maison"}`
        : `Tout est à jour · événements IA caméras & réseau isolés sur ${h?.name ?? "cette maison"}`;
    }

    const items: NotificationItem[] = this.cat === "all" ? all : all.filter((x) => x.category === this.cat);
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-big">${ic("bell", 20)}<span>Aucune notification${this.cat !== "all" ? " dans cette catégorie" : ""} pour le moment</span></div>`;
      return;
    }

    const cams = activeHa()?.cameras ?? [];
    listEl.innerHTML = items.map((n) => {
      const detail = n.entity_id ? eventCamName(n, cams) : n.detail;
      const imgUrl = n.has_image ? homeApi(S.homeId, `/notifications/${n.id}/image`) : "";
      const vidUrl = n.has_video ? homeApi(S.homeId, `/notifications/${n.id}/video`) : "";
      const thumb = (imgUrl || vidUrl)
        ? `<button type="button" class="nf-thumb" data-zoom="${esc(imgUrl)}" data-zvid="${esc(vidUrl)}" data-ztitle="${esc(n.title)}" data-zsub="${esc(`${detail} · ${relTime(n.ts)}`)}" aria-label="Agrandir ${esc(n.title)}">${imgUrl ? `<img src="${esc(imgUrl)}" alt="" loading="lazy" />` : catIcon(n.category)}</button>`
        : `<span class="nf-ico">${catIcon(n.category)}</span>`;
      return `
      <div class="nf-row${n.read ? "" : " unread"}${n.severity === "alert" ? " sev-alert" : ""}">
        ${thumb}
        <div class="nf-main">
          <div class="nf-top"><b>${esc(n.title)}</b><span class="nf-time">${esc(relTime(n.ts))}</span></div>
          ${detail ? `<p class="nf-det">${esc(detail)}</p>` : ""}
        </div>
        <div class="nf-acts">
          <a class="btn sm" href="${catHref(n.category)}">Voir</a>
          ${!n.read ? `<button type="button" class="btn sm" data-read="${n.id}" aria-label="Marquer comme lu">${ic("check", 13)}</button>` : ""}
          <button type="button" class="ibtn" data-del="${n.id}" aria-label="Supprimer">${ic("x", 14)}</button>
        </div>
      </div>`;
    }).join("");
  }

  private onClick = async (e: Event) => {
    const t = e.target as HTMLElement;
    const zoom = t.closest<HTMLButtonElement>("[data-zoom]");
    if (zoom) {
      const dlg = this.root.querySelector<HTMLDialogElement>('[data-b="lb"]');
      const media = this.root.querySelector<HTMLElement>('[data-b="lb-media"]');
      const ttl = this.root.querySelector<HTMLElement>('[data-b="lb-title"]');
      const sub = this.root.querySelector<HTMLElement>('[data-b="lb-sub"]');
      if (dlg && media) {
        const vurl = zoom.dataset.zvid || "";
        const iurl = zoom.dataset.zoom || "";
        media.innerHTML = vurl
          ? `<video class="nf-lb-vid" controls autoplay muted playsinline loop${iurl ? ` poster="${esc(iurl)}"` : ""} src="${esc(vurl)}"></video>`
          : `<img class="nf-lb-img" src="${esc(iurl)}" alt="" />`;
        if (ttl) ttl.textContent = zoom.dataset.ztitle ?? "";
        if (sub) sub.textContent = zoom.dataset.zsub ?? "";
        dlg.showModal();
      }
      return;
    }
    if (t.closest('[data-act="lb-close"]') || t.matches('[data-b="lb"]')) {
      this.root.querySelector<HTMLVideoElement>('[data-b="lb-media"] video')?.pause();
      this.root.querySelector<HTMLDialogElement>('[data-b="lb"]')?.close();
      return;
    }
    const pill = t.closest<HTMLButtonElement>("[data-ncat]");
    if (pill) {
      this.cat = pill.dataset.ncat as Cat;
      this.root.querySelectorAll<HTMLButtonElement>("[data-ncat]").forEach((b) => b.classList.toggle("on", b.dataset.ncat === this.cat));
      this.render();
      return;
    }
    const readBtn = t.closest<HTMLButtonElement>("[data-read]");
    if (readBtn) {
      await send("POST", homeApi(S.homeId, "/notifications/read"), { id: Number(readBtn.dataset.read) });
      void loadNotifs();
      return;
    }
    const delBtn = t.closest<HTMLButtonElement>("[data-del]");
    if (delBtn) {
      await send("DELETE", homeApi(S.homeId, `/notifications/${Number(delBtn.dataset.del)}`));
      void loadNotifs();
      return;
    }
    const act = t.closest<HTMLButtonElement>("[data-act]")?.dataset.act;
    if (act === "refresh") {
      void loadNotifs();
    } else if (act === "read-all") {
      await send("POST", homeApi(S.homeId, "/notifications/read"), {});
      void loadNotifs();
    } else if (act === "ios-settings") {
      openIosSettings();
    } else if (act === "push-test") {
      this.pushMsg = "Envoi d’une notification de test…";
      this.renderOsBtn();
      const res = await triggerPushTest(S.homeId);
      if (res?.ok) {
        this.pushMsg = `Push APNs envoyé sur ${res.sent ?? 1} appareil${(res.sent ?? 1) > 1 ? "s" : ""} ✓`;
      } else if (isIosNative()) {
        notifyIosLocal({
          title: "Test Dari · Alertes iPhone",
          subtitle: activeHome()?.name ?? "Maison",
          body: res?.configured
            ? (res.detail || "Bannière locale OK — vérifiez la connexion APNs.")
            : "Bannière iPhone OK · ajoutez votre clé APNs (.p8) sur le serveur pour les alertes app fermée.",
          url: "#notifs",
          homeId: S.homeId,
        });
        this.pushMsg = res?.configured
          ? (res.detail || "Bannière locale affichée (token APNs en attente).")
          : "Bannière iPhone affichée ✓ — ajoutez votre clé .p8 sur le serveur pour le push écran verrouillé.";
      } else {
        this.pushMsg = res?.detail || "Échec d’envoi du test push.";
      }
      this.renderOsBtn();
    } else if (act === "os-push") {
      if (isIosNative()) {
        if (this.iosPerm === "denied") {
          openIosSettings();
          return;
        }
        this.iosPerm = await requestIosPermission();
        if (this.iosPerm === "granted") {
          await syncIosPushRegistration(true);
          this.pushStatus = await fetchPushStatus();
          notifyIosLocal({
            title: "Alertes Dari activées",
            subtitle: activeHome()?.name ?? "Maison",
            body: "Vous recevrez les détections caméras et alertes réseau sur cet iPhone.",
            url: "#cameras",
            homeId: S.homeId,
          });
          this.pushMsg = "Alertes iPhone activées ✓";
        } else {
          this.pushMsg = "Autorisation refusée — réactivez dans Réglages iOS.";
        }
        this.renderOsBtn();
        return;
      }
      if (typeof Notification !== "undefined") {
        const enabled = localStorage.getItem("dari_browser_notifs") === "1" && Notification.permission === "granted";
        if (enabled) {
          localStorage.setItem("dari_browser_notifs", "0");
        } else {
          const perm = await Notification.requestPermission();
          if (perm === "granted") {
            localStorage.setItem("dari_browser_notifs", "1");
            new Notification("Dari · Alertes activées", { body: `Vous recevrez les alertes IA en direct pour ${activeHome()?.name ?? "votre maison"}.` });
          }
        }
        this.renderOsBtn();
      }
    }
  };
}
