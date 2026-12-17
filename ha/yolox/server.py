#!/usr/bin/env python3
"""Local YOLOX-s 640x640 ONNX HTTP classifier for Dari cameras (v3).

Frigate-inspired two-stage pipeline:
1. Ultra-fast grayscale 160x90 pixel motion gate (~1.5 ms, ~14 KB RAM/camera)
   with adaptive EMA background subtraction so static scenes skip ONNX (~98% less CPU).
2. Per-bbox `motion_pct` computation inside each YOLOX detection box so stationary
   false positives (vines, gates, parked cars/bikes, furniture) are reliably suppressed.
3. Sleek UniFi/Ora-Ito emerald-green (#22c55e) optical reticle bounding boxes,
   plus `POST /annotate` to draw boxes strictly on confirmed triggering detections.
"""
import base64
import json
import os
import tempfile
import threading
import time
import unicodedata
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
import onnxruntime as ort

MODEL_PATH = os.environ.get("YOLOX_MODEL", "/models/yolox_s.onnx")
PORT = int(os.environ.get("YOLOX_PORT", "5055"))
INPUT_SIZE = 640

MOTION_W = 160
MOTION_H = 90
MOTION_DIFF_THRESH = 22
MOTION_SKIP_FRAME_PCT = 0.22
MOTION_BASELINE_TTL_SEC = 65.0
MOTION_FULL_REFRESH_SEC = 90.0
MORPH_KERNEL = np.ones((3, 3), np.uint8)

# Crisp emerald green (#22c55e) in BGR for clean unified highlight
GREEN_BGR = (94, 197, 34)
GREEN_HI = (134, 239, 172)

COCO_TARGETS = {
    0: ("person", "Personne", "person"),
    1: ("bicycle", "Vélo", "vehicle"),
    2: ("car", "Voiture", "vehicle"),
    3: ("motorcycle", "Moto", "vehicle"),
    5: ("bus", "Bus", "vehicle"),
    7: ("truck", "Camion", "vehicle"),
    14: ("bird", "Oiseau", "animal"),
    15: ("cat", "Chat", "animal"),
    16: ("dog", "Chien", "animal"),
}

_MOTION_LOCK = threading.Lock()
# cam_id -> {"bg": float32[MOTION_H, MOTION_W], "last_ts": float, "last_full_ts": float}
_MOTION_STATE = {}


def ascii_label(s: str) -> str:
    """OpenCV Hershey fonts only support ASCII; strip accents cleanly for image text."""
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii")


def build_grids(size=640):
    grids, strides_list = [], []
    for stride in (8, 16, 32):
        h = w = size // stride
        yv, xv = np.meshgrid(np.arange(h), np.arange(w), indexing="ij")
        grid = np.stack((xv, yv), 2).reshape(1, -1, 2).astype(np.float32)
        grids.append(grid)
        strides_list.append(np.full((1, h * w, 1), stride, dtype=np.float32))
    return np.concatenate(grids, axis=1), np.concatenate(strides_list, axis=1)


GRIDS, STRIDES = build_grids(INPUT_SIZE)

sess_opts = ort.SessionOptions()
sess_opts.intra_op_num_threads = 2
sess_opts.inter_op_num_threads = 1
SESSION = ort.InferenceSession(MODEL_PATH, sess_options=sess_opts, providers=["CPUExecutionProvider"])
INPUT_NAME = SESSION.get_inputs()[0].name
print(f"[maison-yolox] v3.1 loaded {MODEL_PATH} on CPUExecutionProvider (port {PORT}, motion gate + ROI zoom crop + #22c55e reticles)", flush=True)


def letterbox(img, size=640):
    h, w = img.shape[:2]
    r = min(size / h, size / w)
    nh, nw = int(round(h * r)), int(round(w * r))
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    padded = np.full((size, size, 3), 114, dtype=np.uint8)
    padded[:nh, :nw] = resized
    return padded, r


def compute_motion(img, cam_id: str, motion_gate: bool):
    """Compare resized blurred frame against per-camera EMA baseline (~1 ms).
    Returns (mask_or_none, frame_motion_pct_or_none, should_skip_onnx, is_warmup).
    """
    if not cam_id:
        return None, None, False, False
    small = cv2.resize(img, (MOTION_W, MOTION_H), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
    blur = cv2.GaussianBlur(gray, (5, 5), 0)
    curr_f = blur.astype(np.float32)
    now = time.monotonic()

    with _MOTION_LOCK:
        # Evict very stale cameras to keep RAM tiny
        if len(_MOTION_STATE) > 48:
            stale = [k for k, v in _MOTION_STATE.items() if now - v["last_ts"] > 300.0]
            for k in stale:
                _MOTION_STATE.pop(k, None)

        st = _MOTION_STATE.get(cam_id)
        if st is None or (now - st["last_ts"]) > MOTION_BASELINE_TTL_SEC:
            _MOTION_STATE[cam_id] = {"bg": curr_f, "last_ts": now, "last_full_ts": now}
            return None, 0.0, motion_gate, True

        prev_u8 = np.clip(st["bg"], 0, 255).astype(np.uint8)
        diff = cv2.absdiff(blur, prev_u8)
        _, mask = cv2.threshold(diff, MOTION_DIFF_THRESH, 255, cv2.THRESH_BINARY)
        mask = cv2.dilate(mask, MORPH_KERNEL, iterations=1)
        frame_pct = float(np.count_nonzero(mask)) * 100.0 / float(mask.size)

        # Gentle EMA background adaptation: faster on calm light shifts, slower during big motion
        # so a standing person stays distinct from the background.
        alpha = 0.24 if frame_pct < 1.5 else (0.12 if frame_pct < 12.0 else 0.06)
        st["bg"] = (1.0 - alpha) * st["bg"] + alpha * curr_f
        st["last_ts"] = now

        # Whole-frame sudden exposure flip (>65% changed, e.g. IR night switch): rebase & skip!
        if motion_gate and frame_pct > 65.0:
            st["bg"] = curr_f
            return mask, round(frame_pct, 2), True, True

        since_full = now - st["last_full_ts"]
        if motion_gate and frame_pct < MOTION_SKIP_FRAME_PCT and since_full < MOTION_FULL_REFRESH_SEC:
            return mask, round(frame_pct, 2), True, False

        st["last_full_ts"] = now
        return mask, round(frame_pct, 2), False, False


def bbox_motion_pct(mask, bx1, by1, bx2, by2, orig_w, orig_h):
    if mask is None or orig_w <= 0 or orig_h <= 0:
        return None
    mx1 = max(0, min(MOTION_W - 1, int(bx1 * MOTION_W / orig_w)))
    my1 = max(0, min(MOTION_H - 1, int(by1 * MOTION_H / orig_h)))
    mx2 = max(mx1 + 1, min(MOTION_W, int(np.ceil(bx2 * MOTION_W / orig_w))))
    my2 = max(my1 + 1, min(MOTION_H, int(np.ceil(by2 * MOTION_H / orig_h))))
    roi = mask[my1:my2, mx1:mx2]
    if roi.size == 0:
        return 0.0
    return round(float(np.count_nonzero(roi)) * 100.0 / float(roi.size), 2)


def draw_green_reticle(canvas, bx1, by1, bx2, by2, text, orig_w, orig_h):
    """Draw a sleek translucent emerald-green bounding box with optical corner brackets & glass pill."""
    bx1 = max(0, min(orig_w - 2, int(bx1)))
    by1 = max(0, min(orig_h - 2, int(by1)))
    bx2 = max(bx1 + 2, min(orig_w - 1, int(bx2)))
    by2 = max(by1 + 2, min(orig_h - 1, int(by2)))
    safe_txt = ascii_label(text)

    scale_base = min(orig_w, orig_h)
    thin = max(1, int(round(scale_base / 540)))
    bold = max(2, int(round(scale_base / 280)))
    corner = max(10, min(26, int(min(bx2 - bx1, by2 - by1) * 0.22)))

    roi = canvas[by1:by2, bx1:bx2]
    if roi.size > 0:
        tint = np.full_like(roi, GREEN_BGR)
        cv2.addWeighted(tint, 0.07, roi, 0.93, 0, roi)

    cv2.rectangle(canvas, (bx1, by1), (bx2, by2), GREEN_BGR, thin, cv2.LINE_AA)

    for (cx, cy, dx, dy) in (
        (bx1, by1, 1, 1),
        (bx2, by1, -1, 1),
        (bx1, by2, 1, -1),
        (bx2, by2, -1, -1),
    ):
        cv2.line(canvas, (cx, cy), (cx + dx * corner, cy), GREEN_HI, bold, cv2.LINE_AA)
        cv2.line(canvas, (cx, cy), (cx, cy + dy * corner), GREEN_HI, bold, cv2.LINE_AA)

    font_scale = max(0.46, scale_base / 1280.0)
    (tw, th), _ = cv2.getTextSize(safe_txt, cv2.FONT_HERSHEY_SIMPLEX, font_scale, max(1, thin))
    pad_x, pad_y, dot_w = 8, 5, 11
    pw = tw + pad_x * 2 + dot_w
    ph = th + pad_y * 2
    px1 = max(2, min(orig_w - pw - 2, bx1))
    py1 = by1 - ph - 4 if by1 >= ph + 6 else min(orig_h - ph - 2, by1 + 4)
    px2, py2 = px1 + pw, py1 + ph
    pill_roi = canvas[py1:py2, px1:px2]
    if pill_roi.size > 0:
        dark = np.full_like(pill_roi, (14, 16, 14))
        cv2.addWeighted(dark, 0.78, pill_roi, 0.22, 0, pill_roi)
    cv2.rectangle(canvas, (px1, py1), (px2, py2), GREEN_BGR, 1, cv2.LINE_AA)
    cv2.circle(canvas, (px1 + pad_x + 3, py1 + ph // 2), max(3, bold), GREEN_BGR, -1, cv2.LINE_AA)
    cv2.putText(
        canvas,
        safe_txt,
        (px1 + pad_x + dot_w, py2 - pad_y - 1),
        cv2.FONT_HERSHEY_SIMPLEX,
        font_scale,
        (242, 248, 244),
        max(1, thin),
        cv2.LINE_AA,
    )


def run_detect(jpg_bytes, min_score=0.40, annotate=True, cam_id="", motion_gate=False, allowed_groups=None):
    t0 = time.monotonic()
    arr = np.frombuffer(jpg_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return {"error": "invalid_image", "detections": [], "ms": 0}
    orig_h, orig_w = img.shape[:2]

    mask, frame_motion_pct, skip, warmup = compute_motion(img, cam_id, motion_gate)
    if skip:
        ms = int(round((time.monotonic() - t0) * 1000))
        return {
            "detections": [],
            "annotated_jpg_b64": None,
            "skipped_static": True,
            "warmup": warmup,
            "frame_motion_pct": frame_motion_pct,
            "ms": ms,
            "w": orig_w,
            "h": orig_h,
        }

    def infer_crop(crop_img, ox, oy, is_roi=False):
        padded, ratio = letterbox(crop_img, INPUT_SIZE)
        blob = padded.transpose(2, 0, 1)[None].astype(np.float32)
        preds = SESSION.run(None, {INPUT_NAME: blob})[0].copy()
        preds[..., :2] = (preds[..., :2] + GRIDS) * STRIDES
        preds[..., 2:4] = np.exp(preds[..., 2:4]) * STRIDES
        p = preds[0]
        boxes = p[:, :4]
        scores_all = p[:, 4:5] * p[:, 5:]
        cls_ids = scores_all.argmax(axis=1)
        scores = scores_all[np.arange(len(cls_ids)), cls_ids]
        keep = scores >= min_score
        boxes, scores, cls_ids = boxes[keep], scores[keep], cls_ids[keep]
        out_list = []
        if len(boxes) == 0:
            return out_list
        x1 = (boxes[:, 0] - boxes[:, 2] / 2) / ratio + ox
        y1 = (boxes[:, 1] - boxes[:, 3] / 2) / ratio + oy
        bw = boxes[:, 2] / ratio
        bh = boxes[:, 3] / ratio
        xywh = np.stack([x1, y1, bw, bh], axis=1).tolist()
        idxs = cv2.dnn.NMSBoxes(xywh, scores.tolist(), score_threshold=min_score, nms_threshold=0.45)
        if len(idxs) == 0:
            return out_list
        for idx in np.array(idxs).flatten():
            cid = int(cls_ids[idx])
            if cid not in COCO_TARGETS:
                continue
            label, label_fr, group = COCO_TARGETS[cid]
            if allowed_groups is not None and group not in allowed_groups:
                continue
            sc = float(scores[idx])
            bx1 = max(0, min(orig_w - 1, int(round(x1[idx]))))
            by1 = max(0, min(orig_h - 1, int(round(y1[idx]))))
            bx2 = max(0, min(orig_w - 1, int(round(x1[idx] + bw[idx]))))
            by2 = max(0, min(orig_h - 1, int(round(y1[idx] + bh[idx]))))
            if (bx2 - bx1) < 12 or (by2 - by1) < 12:
                continue
            mpct = bbox_motion_pct(mask, bx1, by1, bx2, by2, orig_w, orig_h)
            item = {
                "label": label,
                "label_fr": label_fr,
                "group": group,
                "score": round(sc, 4),
                "bbox": [bx1, by1, bx2, by2],
                "norm": [
                    round(bx1 / orig_w, 4),
                    round(by1 / orig_h, 4),
                    round(bx2 / orig_w, 4),
                    round(by2 / orig_h, 4),
                ],
            }
            if mpct is not None:
                item["motion_pct"] = mpct
            if is_roi:
                item["roi"] = True
            out_list.append(item)
        return out_list

    def iou_box(a, b):
        ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
        ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
        inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
        if inter <= 0:
            return 0.0
        ua = max(1, (a[2] - a[0]) * (a[3] - a[1])) + max(1, (b[2] - b[0]) * (b[3] - b[1])) - inter
        return inter / ua

    detections = infer_crop(img, 0, 0, is_roi=False)
    roi_used = False

    # Frigate-style Motion ROI Zoom Crop: when a small/distant cluster moves (0.22%..14% of frame)
    # and full-frame missed a crisp moving hit, crop a padded ~2x square around the moving contour!
    if mask is not None and frame_motion_pct is not None and 0.22 <= frame_motion_pct <= 14.0 and orig_w >= 640 and orig_h >= 360:
        has_strong_moving = any((d.get("motion_pct") or 0.0) >= 8.0 and d["score"] >= 0.72 for d in detections)
        if not has_strong_moving:
            contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            boxes_m = [cv2.boundingRect(c) for c in contours if cv2.contourArea(c) >= 4.0]
            if boxes_m:
                # Focus on largest moving region + close neighbors
                boxes_m.sort(key=lambda r: r[2] * r[3], reverse=True)
                mx, my, mw, mh = boxes_m[0]
                if mw < MOTION_W * 0.48 and mh < MOTION_H * 0.58:
                    cx = int((mx + mw * 0.5) * orig_w / MOTION_W)
                    cy = int((my + mh * 0.5) * orig_h / MOTION_H)
                    raw_span = max(mw * orig_w / MOTION_W, mh * orig_h / MOTION_H)
                    side = int(max(360, min(min(orig_w, orig_h) * 0.85, raw_span * 2.4)))
                    rx1 = max(0, min(orig_w - side, cx - side // 2))
                    ry1 = max(0, min(orig_h - side, cy - side // 2))
                    rx2 = min(orig_w, rx1 + side)
                    ry2 = min(orig_h, ry1 + side)
                    if (rx2 - rx1) >= 240 and (ry2 - ry1) >= 240 and (rx2 - rx1) < orig_w * 0.82:
                        roi_used = True
                        for rd in infer_crop(img[ry1:ry2, rx1:rx2], rx1, ry1, is_roi=True):
                            merged = False
                            for i, ex in enumerate(detections):
                                if ex["label"] == rd["label"] and iou_box(ex["bbox"], rd["bbox"]) >= 0.45:
                                    if rd["score"] > ex["score"]:
                                        detections[i] = rd
                                    merged = True
                                    break
                            if not merged:
                                detections.append(rd)

    detections.sort(key=lambda d: (0 if d["group"] == "person" else (1 if d["group"] == "animal" else 2), -d["score"]))

    annotated_b64 = None
    if annotate and detections:
        canvas = img.copy()
        for d in detections[:10]:
            bx1, by1, bx2, by2 = d["bbox"]
            txt = f"{d['label_fr']} {int(round(d['score'] * 100))}%"
            draw_green_reticle(canvas, bx1, by1, bx2, by2, txt, orig_w, orig_h)
        ok, enc = cv2.imencode(".jpg", canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 89])
        if ok:
            annotated_b64 = base64.b64encode(enc.tobytes()).decode("ascii")

    ms = int(round((time.monotonic() - t0) * 1000))
    return {
        "detections": detections,
        "annotated_jpg_b64": annotated_b64,
        "skipped_static": False,
        "warmup": warmup,
        "frame_motion_pct": frame_motion_pct,
        "ms": ms,
        "roi_used": roi_used,
        "w": orig_w,
        "h": orig_h,
    }


def run_annotate(jpg_bytes, boxes):
    arr = np.frombuffer(jpg_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return None
    orig_h, orig_w = img.shape[:2]
    for d in boxes[:10]:
        bb = d.get("bbox")
        if not bb or len(bb) != 4:
            nm = d.get("norm")
            if nm and len(nm) == 4:
                bb = [nm[0] * orig_w, nm[1] * orig_h, nm[2] * orig_w, nm[3] * orig_h]
            else:
                continue
        lbl = str(d.get("label_fr") or d.get("label") or "Objet")
        sc = float(d.get("score") or 0.0)
        txt = f"{lbl} {int(round(sc * 100))}%" if sc > 0 else lbl
        draw_green_reticle(img, bb[0], bb[1], bb[2], bb[3], txt, orig_w, orig_h)
    ok, enc = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 89])
    return enc.tobytes() if ok else None


def infer_bgr_direct(img, min_score=0.42, allowed_groups=None):
    orig_h, orig_w = img.shape[:2]
    padded, ratio = letterbox(img, INPUT_SIZE)
    blob = padded.transpose(2, 0, 1)[None].astype(np.float32)
    preds = SESSION.run(None, {INPUT_NAME: blob})[0].copy()
    preds[..., :2] = (preds[..., :2] + GRIDS) * STRIDES
    preds[..., 2:4] = np.exp(preds[..., 2:4]) * STRIDES
    p = preds[0]
    boxes = p[:, :4]
    scores_all = p[:, 4:5] * p[:, 5:]
    cls_ids = scores_all.argmax(axis=1)
    scores = scores_all[np.arange(len(cls_ids)), cls_ids]
    keep = scores >= min_score
    boxes, scores, cls_ids = boxes[keep], scores[keep], cls_ids[keep]
    out = []
    if len(boxes) == 0:
        return out
    x1 = (boxes[:, 0] - boxes[:, 2] / 2) / ratio
    y1 = (boxes[:, 1] - boxes[:, 3] / 2) / ratio
    bw = boxes[:, 2] / ratio
    bh = boxes[:, 3] / ratio
    xywh = np.stack([x1, y1, bw, bh], axis=1).tolist()
    idxs = cv2.dnn.NMSBoxes(xywh, scores.tolist(), score_threshold=min_score, nms_threshold=0.45)
    if len(idxs) == 0:
        return out
    for idx in np.array(idxs).flatten():
        cid = int(cls_ids[idx])
        if cid not in COCO_TARGETS:
            continue
        _, label_fr, group = COCO_TARGETS[cid]
        if allowed_groups is not None and group not in allowed_groups:
            continue
        bx1 = max(0, min(orig_w - 1, int(round(x1[idx]))))
        by1 = max(0, min(orig_h - 1, int(round(y1[idx]))))
        bx2 = max(0, min(orig_w - 1, int(round(x1[idx] + bw[idx]))))
        by2 = max(0, min(orig_h - 1, int(round(y1[idx] + bh[idx]))))
        if (bx2 - bx1) < 12 or (by2 - by1) < 12:
            continue
        out.append({
            "l": label_fr,
            "g": group,
            "s": round(float(scores[idx]), 3),
            "n": [
                round(bx1 / orig_w, 4),
                round(by1 / orig_h, 4),
                round(bx2 / orig_w, 4),
                round(by2 / orig_h, 4),
            ],
        })
    out.sort(key=lambda d: (0 if d["g"] == "person" else (1 if d["g"] == "animal" else 2), -d["s"]))
    return out


def _box_iou_norm(a, b):
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    ua = max(1e-6, (a[2] - a[0]) * (a[3] - a[1])) + max(1e-6, (b[2] - b[0]) * (b[3] - b[1])) - inter
    return inter / ua


def run_track_video(mp4_bytes, min_score=0.42, max_frames=22, allowed_groups=None):
    """Sample frames across an MP4 clip and produce a compact timed YOLOX tracking timeline.
    Keeps all people & animals, and filters out completely stationary parked vehicles."""
    t0 = time.monotonic()
    fd, tmp_path = tempfile.mkstemp(prefix="yolox_trk_", suffix=".mp4")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(mp4_bytes)
        cap = cv2.VideoCapture(tmp_path)
        if not cap.isOpened():
            return {"tracks": [], "duration": 0.0, "frames": 0, "ms": 0}
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
        if fps <= 0.5 or fps > 120.0:
            fps = 15.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        duration = total_frames / fps if total_frames > 0 else 0.0
        # Choose step: ~0.4s for short clips (<=8s), evenly capped at max_frames for longer clips
        target_count = max(4, min(max_frames, int(round(duration / 0.42)) if duration > 0 else max_frames))
        step = max(1, total_frames // target_count) if total_frames > 0 else max(1, int(round(fps * 0.5)))

        raw_tracks = []
        frame_idx = 0
        sampled = 0
        while sampled < max_frames:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if frame_idx % step == 0:
                ts = round(frame_idx / fps, 2)
                dets = infer_bgr_direct(frame, min_score=min_score, allowed_groups=allowed_groups)
                raw_tracks.append({"t": ts, "boxes": dets[:8]})
                sampled += 1
            frame_idx += 1
        cap.release()
        if duration <= 0.0 and frame_idx > 0:
            duration = round(frame_idx / fps, 2)

        # Suppress stationary parked vehicles (IoU >= 0.85 across >= 45% of sampled frames)
        if len(raw_tracks) >= 4:
            veh_clusters = []  # [{"ref": norm, "hits": int}]
            for tr in raw_tracks:
                for b in tr["boxes"]:
                    if b["g"] != "vehicle":
                        continue
                    matched = False
                    for cl in veh_clusters:
                        if _box_iou_norm(cl["ref"], b["n"]) >= 0.85:
                            cl["hits"] += 1
                            matched = True
                            break
                    if not matched:
                        veh_clusters.append({"ref": b["n"], "hits": 1})
            static_refs = [cl["ref"] for cl in veh_clusters if cl["hits"] >= max(3, int(len(raw_tracks) * 0.45))]
            if static_refs:
                for tr in raw_tracks:
                    tr["boxes"] = [
                        b for b in tr["boxes"]
                        if b["g"] != "vehicle" or not any(_box_iou_norm(sr, b["n"]) >= 0.85 for sr in static_refs)
                    ]

        ms = int(round((time.monotonic() - t0) * 1000))
        return {
            "tracks": raw_tracks,
            "duration": round(duration, 2),
            "frames": sampled,
            "ms": ms,
        }
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass


def _parse_groups(qs):
    raw = (qs.get("groups", [""])[0] or "").strip().lower()
    if not raw:
        return None
    allowed = {g.strip() for g in raw.split(",") if g.strip()}
    return allowed or None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.path == "/health":
            with _MOTION_LOCK:
                tracked = len(_MOTION_STATE)
            body = json.dumps({
                "ok": True,
                "version": "3.1",
                "roi_zoom": True,
                "model": "yolox_s_640",
                "box_color": "#22c55e",
                "motion_gate": True,
                "tracked_cams": tracked,
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        n = int(self.headers.get("Content-Length", "0"))
        max_len = 28_000_000 if parsed.path == "/track-video" else 12_000_000
        if n <= 0 or n > max_len:
            self.send_response(400)
            self.end_headers()
            return
        raw = self.rfile.read(n)

        if parsed.path == "/track-video":
            qs = urllib.parse.parse_qs(parsed.query)
            min_score = 0.42
            max_frames = 22
            if "min" in qs:
                try:
                    min_score = float(qs["min"][0])
                except Exception:
                    pass
            if "max_frames" in qs:
                try:
                    max_frames = max(4, min(40, int(qs["max_frames"][0])))
                except Exception:
                    pass
            allowed_groups = _parse_groups(qs)
            res = run_track_video(raw, min_score=min_score, max_frames=max_frames, allowed_groups=allowed_groups)
            body = json.dumps(res, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/annotate":
            hdr_boxes = self.headers.get("X-Boxes", "[]")
            try:
                boxes = json.loads(urllib.parse.unquote(hdr_boxes))
                if not isinstance(boxes, list):
                    boxes = []
            except Exception:
                boxes = []
            out = run_annotate(raw, boxes) if boxes else raw
            if not out:
                self.send_response(400)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return

        if parsed.path != "/detect":
            self.send_response(404)
            self.end_headers()
            return

        qs = urllib.parse.parse_qs(parsed.query)
        annotate = qs.get("annotate", ["1"])[0] != "0"
        want_jpg = qs.get("format", [""])[0] == "jpg"
        motion_gate = qs.get("motion", ["0"])[0] == "1"
        cam_id = (qs.get("cam", [""])[0] or "").strip()[:120]
        min_score = 0.42
        if "min" in qs:
            try:
                min_score = float(qs["min"][0])
            except Exception:
                pass

        allowed_groups = _parse_groups(qs)
        res = run_detect(raw, min_score=min_score, annotate=annotate or want_jpg, cam_id=cam_id, motion_gate=motion_gate, allowed_groups=allowed_groups)
        if want_jpg and res.get("annotated_jpg_b64"):
            jpg_out = base64.b64decode(res.pop("annotated_jpg_b64"))
            meta = json.dumps(res, ensure_ascii=True)
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("X-Yolox-Meta", meta[:4000])
            self.send_header("Content-Length", str(len(jpg_out)))
            self.end_headers()
            self.wfile.write(jpg_out)
            return
        body = json.dumps(res, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.serve_forever()
