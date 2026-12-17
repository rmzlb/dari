/* Global native-feel pull-to-refresh for mobile web & iOS Capacitor WKWebView.
   Works across every section without jarring full-page white reloads. */

const THRESHOLD = 66;
const MAX_PULL = 112;

function hasScrolledAncestor(el: EventTarget | null): boolean {
  let cur = el instanceof HTMLElement ? el : null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const st = getComputedStyle(cur);
    const oy = st.overflowY;
    if ((oy === "auto" || oy === "scroll") && cur.scrollTop > 1) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isBlockedTarget(el: EventTarget | null): boolean {
  if (document.querySelector("dialog[open], .drw.open, .ck:not([hidden])")) return true;
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest('input, textarea, select, [data-st="viewport"], .ca-lb-stage, .pt-stage')) return true;
  return hasScrolledAncestor(el);
}

export function initPullToRefresh(onRefresh: () => Promise<void>): void {
  if (typeof window === "undefined" || !("ontouchstart" in window)) return;

  const pill = document.createElement("div");
  pill.className = "ptr-pill";
  pill.setAttribute("aria-live", "polite");
  pill.innerHTML = `<span class="ptr-ic" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg></span><span class="ptr-tx">Tirer pour actualiser</span>`;
  document.body.appendChild(pill);

  const tx = pill.querySelector<HTMLElement>(".ptr-tx")!;
  const ic = pill.querySelector<HTMLElement>(".ptr-ic")!;

  let active = false;
  let refreshing = false;
  let startX = 0;
  let startY = 0;
  let pull = 0;
  let armed = false;

  const setVisual = (px: number, state: "idle" | "pull" | "armed" | "spin") => {
    if (state === "idle") {
      pill.classList.remove("show", "armed", "spin");
      pill.style.transform = "";
      ic.style.transform = "";
      return;
    }
    pill.classList.add("show");
    pill.classList.toggle("armed", state === "armed");
    pill.classList.toggle("spin", state === "spin");
    pill.style.transform = `translate3d(-50%, ${Math.round(px)}px, 0)`;
    if (state !== "spin") {
      const deg = Math.min(180, Math.round((px / THRESHOLD) * 180));
      ic.style.transform = `rotate(${deg}deg)`;
    } else {
      ic.style.transform = "";
    }
    tx.textContent =
      state === "spin" ? "Actualisation…" : state === "armed" ? "Relâcher pour actualiser" : "Tirer pour actualiser";
  };

  window.addEventListener(
    "touchstart",
    (ev) => {
      if (refreshing || ev.touches.length !== 1) return;
      if (window.scrollY > 1 || isBlockedTarget(ev.target)) return;
      active = true;
      armed = false;
      pull = 0;
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
    },
    { passive: true },
  );

  window.addEventListener(
    "touchmove",
    (ev) => {
      if (!active || refreshing || ev.touches.length !== 1) return;
      if (window.scrollY > 1) {
        active = false;
        setVisual(0, "idle");
        return;
      }
      const dx = ev.touches[0].clientX - startX;
      const dy = ev.touches[0].clientY - startY;
      if (dy <= 0) {
        if (pull > 0) {
          pull = 0;
          setVisual(0, "idle");
        }
        return;
      }
      if (pull === 0 && (dy < 10 || dy < Math.abs(dx) * 1.35)) return;
      // Rubber-band damping so pulling feels tactile like native iOS
      pull = Math.min(MAX_PULL, Math.pow(dy, 0.84) * 1.45);
      const nowArmed = pull >= THRESHOLD;
      if (nowArmed && !armed) {
        armed = true;
        window.__DARI_IOS__?.haptic?.("light");
      } else if (!nowArmed && armed) {
        armed = false;
      }
      setVisual(pull, armed ? "armed" : "pull");
    },
    { passive: true },
  );

  const finishTouch = () => {
    if (!active) return;
    active = false;
    if (!armed || refreshing) {
      pull = 0;
      armed = false;
      setVisual(0, "idle");
      return;
    }
    refreshing = true;
    armed = false;
    setVisual(52, "spin");
    const minSpin = new Promise((r) => window.setTimeout(r, 420));
    void Promise.all([onRefresh().catch(() => {}), minSpin]).finally(() => {
      window.__DARI_IOS__?.haptic?.("light");
      refreshing = false;
      pull = 0;
      setVisual(0, "idle");
    });
  };

  window.addEventListener("touchend", finishTouch, { passive: true });
  window.addEventListener("touchcancel", finishTouch, { passive: true });
}
