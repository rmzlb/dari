/* 60fps emerald-green (#22c55e) optical reticle tracking overlay for archived event videos.
   Synchronizes YOLOX-s timed keyframes (meta.tracks) with HTMLVideoElement.currentTime,
   smoothly interpolating moving person/animal/vehicle boxes without re-encoding the clip. */
import type { AiTrackBox, AiTrackFrame, NotificationMeta } from "./types";

function boxIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ix1 = Math.max(a[0], b[0]), iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]), iy2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter <= 0) return 0;
  const ua = Math.max(1e-6, (a[2] - a[0]) * (a[3] - a[1])) + Math.max(1e-6, (b[2] - b[0]) * (b[3] - b[1])) - inter;
  return inter / ua;
}

function centerDist(a: [number, number, number, number], b: [number, number, number, number]): number {
  const dx = (a[0] + a[2] - b[0] - b[2]) * 0.5;
  const dy = (a[1] + a[3] - b[1] - b[3]) * 0.5;
  return Math.hypot(dx, dy);
}

function interpolateBoxes(tracks: AiTrackFrame[], t: number): AiTrackBox[] {
  if (!tracks.length) return [];
  if (tracks.length === 1) return tracks[0].boxes;

  // Find bracketing keyframes k0 <= t <= k1
  let hi = tracks.findIndex((f) => f.t >= t);
  if (hi === -1) {
    const last = tracks[tracks.length - 1];
    return t - last.t <= 1.8 ? last.boxes : [];
  }
  if (hi === 0) {
    return tracks[0].t - t <= 1.8 ? tracks[0].boxes : [];
  }
  const f0 = tracks[hi - 1];
  const f1 = tracks[hi];
  const span = f1.t - f0.t;
  if (span <= 0.01 || span > 2.6) {
    return Math.abs(t - f0.t) <= Math.abs(f1.t - t) ? f0.boxes : f1.boxes;
  }
  const alpha = Math.max(0, Math.min(1, (t - f0.t) / span));
  const used1 = new Set<number>();
  const out: AiTrackBox[] = [];

  for (const b0 of f0.boxes) {
    let bestIdx = -1;
    let bestScore = -1;
    for (let j = 0; j < f1.boxes.length; j++) {
      if (used1.has(j)) continue;
      const b1 = f1.boxes[j];
      if (b1.g !== b0.g) continue;
      const iou = boxIoU(b0.n, b1.n);
      const dist = centerDist(b0.n, b1.n);
      if (iou >= 0.12 || dist <= 0.24) {
        const sc = iou + Math.max(0, 0.24 - dist);
        if (sc > bestScore) {
          bestScore = sc;
          bestIdx = j;
        }
      }
    }
    if (bestIdx !== -1) {
      used1.add(bestIdx);
      const b1 = f1.boxes[bestIdx];
      out.push({
        l: b1.l || b0.l,
        g: b0.g,
        s: b0.s + (b1.s - b0.s) * alpha,
        n: [
          b0.n[0] + (b1.n[0] - b0.n[0]) * alpha,
          b0.n[1] + (b1.n[1] - b0.n[1]) * alpha,
          b0.n[2] + (b1.n[2] - b0.n[2]) * alpha,
          b0.n[3] + (b1.n[3] - b0.n[3]) * alpha,
        ],
      });
    } else if (alpha < 0.55) {
      out.push(b0);
    }
  }
  if (alpha >= 0.45) {
    for (let j = 0; j < f1.boxes.length; j++) {
      if (!used1.has(j)) out.push(f1.boxes[j]);
    }
  }
  return out;
}

/** Exact pixel box of the rendered video frame inside the <video> element (object-fit aware). */
function renderedVideoRect(video: HTMLVideoElement): { x: number; y: number; w: number; h: number } | null {
  const ew = video.offsetWidth;
  const eh = video.offsetHeight;
  if (ew < 16 || eh < 16) return null;
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const fit = getComputedStyle(video).objectFit || "contain";
  const vr = vw / vh;
  const er = ew / eh;
  let rw = ew, rh = eh, ox = 0, oy = 0;
  if (fit === "cover") {
    if (vr > er) { rh = eh; rw = eh * vr; ox = (ew - rw) / 2; }
    else { rw = ew; rh = ew / vr; oy = (eh - rh) / 2; }
  } else if (fit !== "fill") {
    // contain / scale-down
    if (vr > er) { rw = ew; rh = ew / vr; oy = (eh - rh) / 2; }
    else { rh = eh; rw = eh * vr; ox = (ew - rw) / 2; }
  }
  return { x: video.offsetLeft + ox, y: video.offsetTop + oy, w: rw, h: rh };
}

function drawReticle(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  label: string,
  score: number,
  clipW: number,
): void {
  const bw = x2 - x1;
  const bh = y2 - y1;
  if (bw < 10 || bh < 10) return;
  const arm = Math.max(10, Math.min(26, Math.round(Math.min(bw, bh) * 0.24)));

  // Soft translucent emerald fill
  ctx.fillStyle = "rgba(34, 197, 94, 0.08)";
  ctx.fillRect(x1, y1, bw, bh);

  // Thin crisp frame
  ctx.strokeStyle = "rgba(134, 239, 172, 0.45)";
  ctx.lineWidth = 1;
  ctx.strokeRect(x1 + 0.5, y1 + 0.5, bw - 1, bh - 1);

  // Corner optical reticles (#22c55e)
  ctx.strokeStyle = "#22c55e";
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x1, y1 + arm); ctx.lineTo(x1, y1); ctx.lineTo(x1 + arm, y1);
  ctx.moveTo(x2 - arm, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + arm);
  ctx.moveTo(x1, y2 - arm); ctx.lineTo(x1, y2); ctx.lineTo(x1 + arm, y2);
  ctx.moveTo(x2 - arm, y2); ctx.lineTo(x2, y2); ctx.lineTo(x2, y2 - arm);
  ctx.stroke();

  // Frosted dark pill label ("• Personne 89%")
  const txt = `${label} ${Math.round(score * 100)}%`;
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Geist", sans-serif';
  const tw = ctx.measureText(txt).width;
  const pw = tw + 20;
  const ph = 20;
  const px = Math.max(4, Math.min(clipW - pw - 4, x1));
  const py = y1 >= ph + 6 ? y1 - ph - 5 : y1 + 5;

  ctx.fillStyle = "rgba(12, 14, 16, 0.80)";
  ctx.beginPath();
  ctx.roundRect(px, py, pw, ph, 6);
  ctx.fill();
  ctx.strokeStyle = "rgba(34, 197, 94, 0.55)";
  ctx.lineWidth = 1;
  ctx.stroke();

  // Emerald dot
  ctx.fillStyle = "#22c55e";
  ctx.beginPath();
  ctx.arc(px + 8, py + ph / 2, 3, 0, Math.PI * 2);
  ctx.fill();

  // White crisp text
  ctx.fillStyle = "#f4f6f8";
  ctx.textBaseline = "middle";
  ctx.fillText(txt, px + 15, py + ph / 2 + 0.5);
}

/** Attach live 60fps YOLOX tracking boxes on top of a replay <video> element. */
export function attachVideoTracks(video: HTMLVideoElement, meta?: NotificationMeta | null): () => void {
  const host = video.parentElement;
  if (!host || !meta) return () => {};

  // Build tracks from timed meta.tracks, or gracefully fall back to static detections
  let tracks: AiTrackFrame[] = [];
  if (Array.isArray(meta.tracks) && meta.tracks.length > 0) {
    tracks = meta.tracks.filter((f) => typeof f.t === "number" && Array.isArray(f.boxes));
  } else if (Array.isArray(meta.detections) && meta.detections.length > 0) {
    const boxes: AiTrackBox[] = meta.detections
      .filter((d) => Array.isArray(d.norm) && d.norm.length === 4 && (d.label === "person" || d.label === "dog" || d.label === "cat"))
      .map((d) => ({
        l: d.label_fr || d.label,
        g: d.label === "person" ? "person" : "animal",
        s: d.score,
        n: d.norm!,
      }));
    if (boxes.length) tracks = [{ t: 0, boxes }];
  }

  const hasAnyBox = tracks.some((f) => f.boxes.length > 0);
  if (!hasAnyBox) return () => {};

  // Ensure positioning context on parent stage
  if (getComputedStyle(host).position === "static") host.style.position = "relative";

  const canvas = document.createElement("canvas");
  canvas.className = "trk-ov";
  canvas.setAttribute("aria-hidden", "true");
  host.appendChild(canvas);

  let enabled = true;
  const tog = document.createElement("button");
  tog.type = "button";
  tog.className = "trk-tog on";
  tog.textContent = "IA";
  tog.setAttribute("aria-pressed", "true");
  tog.setAttribute("aria-label", "Afficher ou masquer les cadres de détection IA");
  tog.addEventListener("click", (ev) => {
    ev.stopPropagation();
    enabled = !enabled;
    tog.classList.toggle("on", enabled);
    tog.setAttribute("aria-pressed", String(enabled));
    drawOnce();
  });
  host.appendChild(tog);

  const ctx = canvas.getContext("2d");
  let raf: number | null = null;
  let dead = false;

  const drawOnce = () => {
    if (dead || !ctx || !video.isConnected) return;
    const hw = host.clientWidth;
    const hh = host.clientHeight;
    if (hw < 16 || hh < 16) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.round(hw * dpr);
    const ch = Math.round(hh * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, hw, hh);
    if (!enabled) return;

    const rect = renderedVideoRect(video);
    if (!rect) return;
    const boxes = interpolateBoxes(tracks, video.currentTime || 0);
    if (!boxes.length) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    for (const b of boxes) {
      const x1 = rect.x + b.n[0] * rect.w;
      const y1 = rect.y + b.n[1] * rect.h;
      const x2 = rect.x + b.n[2] * rect.w;
      const y2 = rect.y + b.n[3] * rect.h;
      drawReticle(ctx, x1, y1, x2, y2, b.l, b.s, rect.x + rect.w);
    }
    ctx.restore();
  };

  const loop = () => {
    if (dead || !video.isConnected) return;
    drawOnce();
    if (!video.paused && !video.ended) {
      raf = window.requestAnimationFrame(loop);
    } else {
      raf = null;
    }
  };

  const kick = () => {
    drawOnce();
    if (raf == null && !video.paused && !video.ended) raf = window.requestAnimationFrame(loop);
  };

  const events = ["play", "playing", "loadedmetadata", "loadeddata", "seeked", "timeupdate", "pause"] as const;
  for (const ev of events) video.addEventListener(ev, kick);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => drawOnce()) : null;
  ro?.observe(host);
  ro?.observe(video);
  kick();

  return () => {
    dead = true;
    if (raf != null) { window.cancelAnimationFrame(raf); raf = null; }
    for (const ev of events) video.removeEventListener(ev, kick);
    ro?.disconnect();
    canvas.remove();
    tog.remove();
  };
}
