"""Production multi-client Blink IMMIS live-stream & pre-roll NVR hub for Dari + go2rtc.

Features:
- Reuses Home Assistant's already-authenticated Blink coordinator in memory (zero extra 2FA/secrets).
- ONE shared IMMIS TLS producer per camera across unlimited concurrent consumers.
- 18-second rolling RAM MPEG-TS pre-roll ring buffer (~2.2 MB per active camera):
  * Instant live startup (~0.2s) for wired cameras in `warm` mode (`POST /api/dari_blink_live/warm`).
  * `GET /api/dari_blink_live/{eid}.clip.mp4?post_sec=5` captures the EXACT passage (pre-roll + event + post-roll)
    with zero video re-encoding (`-c:v copy`, 0% CPU) — works even without a Blink Cloud subscription!
  * `GET /api/dari_blink_live/{eid}.frame.jpg` decodes the latest live keyframe straight from RAM (~40 ms)
    for continuous local YOLOX-s detection with ZERO extra Blink API calls!
- Staggered per-network handshake lock + instant idle-sibling release on Sync Module switches.
- Seamless continuous auto-renew when Blink closes a cloud liveview window.
"""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import suppress
from datetime import datetime, timedelta, timezone
import logging
import os
import re
import shutil
import ssl
import tempfile
import time
import unicodedata
import urllib.parse

from aiohttp import web
from blinkpy import api as blink_api

from homeassistant.components.http import HomeAssistantView
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.typing import ConfigType

DOMAIN = "dari_blink_live"
CONFIG_SCHEMA = cv.empty_config_schema(DOMAIN)
_LOGGER = logging.getLogger(__name__)

LINGER_SEC = 18.0
LINGER_WIRED_SEC = 45.0
MAX_CONTINUOUS_SEC = 1800.0
PREROLL_SECONDS = 30.0
PREROLL_MAX_BYTES = 4_800_000  # ~4.8 MB = ~30s+ of 720p Blink H.264 @ 100-140 KB/s
STAGGER_GAP_SEC = 1.0
BLINK_POLL_INTERVAL_SEC = 180  # 3 min (vs HA default 300s) — community-safe for Local Storage USB

_HUBS: dict[str, "BlinkCameraHub"] = {}
_WARM_TARGETS: set[str] = set()
_NET_START_LOCKS: dict[str, asyncio.Lock] = {}
_NET_LAST_START: dict[str, float] = {}
_MANIFEST_LOCKS: dict[str, asyncio.Lock] = {}
_MANIFEST_LAST_REFRESH: dict[str, float] = {}


def _parse_iso_ts(val) -> float | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        dt = val if val.tzinfo is not None else val.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    s = str(val).strip()
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def _find_blink_camera(hass: HomeAssistant, entity_id: str):
    st = hass.states.get(entity_id)
    attr_name = st.attributes.get("name") if st else None
    friendly = st.attributes.get("friendly_name") if st else None
    slug = entity_id.removeprefix("camera.").lower()

    for entry in hass.config_entries.async_entries("blink"):
        coord = getattr(entry, "runtime_data", None)
        blink = getattr(coord, "api", None)
        if not blink or not getattr(blink, "cameras", None):
            continue
        cams = blink.cameras
        if attr_name and attr_name in cams:
            return cams[attr_name], blink
        if friendly and friendly in cams:
            return cams[friendly], blink
        for k, cam in cams.items():
            norm = "".join(ch if ch.isalnum() else "_" for ch in k.strip().lower()).strip("_")
            if k.strip().lower() == (attr_name or "").strip().lower() or norm == slug:
                return cam, blink
    return None, None


def _build_immi_auth_header(serial: str, target: urllib.parse.ParseResult) -> bytearray:
    hdr = bytearray([0x00, 0x00, 0x00, 0x28])

    def add_field(val: str, max_len: int) -> None:
        raw = val.encode("utf-8")[:max_len].ljust(max_len, b"\x00")
        hdr.extend(len(raw).to_bytes(4, "big"))
        hdr.extend(raw)

    add_field(serial or "", 16)
    client_id = int(urllib.parse.parse_qs(target.query).get("client_id", ["0"])[0])
    hdr.extend(client_id.to_bytes(4, "big"))
    hdr.extend([0x01, 0x08])
    hdr.extend((64).to_bytes(4, "big"))
    hdr.extend(bytes(64))
    conn_id = target.path.split("/")[-1].split("__")[0]
    add_field(conn_id, 16)
    hdr.extend([0x00, 0x00, 0x00, 0x01])
    return hdr


async def _quiet_command_done(blink, network_id, command_id) -> None:
    if not command_id:
        return
    with suppress(Exception):
        url = f"{blink.urls.base_url}/network/{network_id}/command/{command_id}/done/"
        session = blink.auth.session
        if session is not None:
            async with session.post(url, headers=blink.auth.header, timeout=5) as resp:
                await resp.read()


LATENCY_PKT = bytes([
    0x12, 0x00, 0x00, 0x03, 0xE8, 0x00, 0x00, 0x00, 0x18,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
])


def _chunk_has_keyframe(payload: bytes) -> bool:
    """Fast O(n) check for MPEG-TS random_access_indicator or H.264 SPS/IDR NAL."""
    n = len(payload)
    if n >= 188 and payload[0] == 0x47:
        for off in range(0, n - 6, 188):
            if payload[off] != 0x47:
                break
            afc = (payload[off + 3] >> 4) & 0x03
            if afc in (2, 3) and payload[off + 4] > 0 and (payload[off + 5] & 0x40):
                return True
    return (
        b"\x00\x00\x00\x01\x67" in payload
        or b"\x00\x00\x01\x67" in payload
        or b"\x00\x00\x00\x01\x65" in payload
        or b"\x00\x00\x01\x65" in payload
    )


def _psi_packets(payload: bytes) -> bytes:
    """The PAT and PMT packets of an MPEG-TS chunk, without the audio and video around them.

    A session's first chunks also hold the start of its first keyframe: replayed ahead of a later keyframe,
    that cut-off frame makes hardware decoders (VideoToolbox on Mac and iPhone) stop the whole stream."""
    out = bytearray()
    for off in range(0, len(payload) - 187, 188):
        if payload[off] != 0x47:
            break
        pid = ((payload[off + 1] & 0x1F) << 8) | payload[off + 2]
        afc = (payload[off + 3] >> 4) & 0x03
        start = off + 4 + (1 + payload[off + 4] if afc == 3 else 0)
        if pid == 0:
            out += payload[off:off + 188]
        elif afc in (1, 3) and payload[off + 1] & 0x40 and start < off + 187:
            table = start + 1 + payload[start]
            if table < off + 188 and payload[table] == 0x02:
                out += payload[off:off + 188]
    return bytes(out)


class BlinkCameraHub:
    """Shared single IMMIS session per camera with 18s RAM pre-roll ring, warm mode & auto-renew."""

    def __init__(self, hass: HomeAssistant, entity_id: str) -> None:
        self.hass = hass
        self.entity_id = entity_id
        self.is_wired = False
        self.subscribers: set[asyncio.Queue[bytes | None]] = set()
        self._task: asyncio.Task | None = None
        self._stop_req = asyncio.Event()
        self._first_chunk = asyncio.Event()
        self._last_error: str | None = None
        self._empty_since: float | None = None
        self._session_started_at: float = 0.0
        # Fast late-joiner seed (~260 KB) + 18s pre-roll ring (deque of (mono_ts, chunk))
        self._fast_ring: deque[bytes] = deque()
        self._fast_bytes = 0
        self._session_seq = 0
        self._preroll: deque[tuple[float, int, bool, bytes]] = deque()
        self._preroll_bytes = 0
        self._pat_pmt: list[bytes] = []
        self._session_pat_pmt: dict[int, list[bytes]] = {}
        self.last_jpg: bytes | None = None
        self.last_jpg_ts: float = 0.0
        self._last_chunk_ts: float = 0.0
        self._snap_busy = False

    def is_warm(self) -> bool:
        return self.entity_id in _WARM_TARGETS

    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()

    def ensure_warm(self) -> None:
        if self.is_warm():
            self._empty_since = None
            self._ensure_running()

    def _latest_idr_seed(self) -> list[bytes]:
        """Return PAT/PMT + MPEG-TS chunks starting right at the latest H.264 SPS/IDR keyframe
        of the current IMMIS session so go2rtc/MSE emits video+audio on packet 1 (< 80 ms!)."""
        if not self._preroll:
            return list(self._pat_pmt[:2]) + list(self._fast_ring)
        cur_sid = self._session_seq
        items = [it for it in self._preroll if it[1] == cur_sid]
        if not items:
            return list(self._pat_pmt[:2])
        # Find most recent keyframe with >= 14 KB trailing data (or earlier keyframe if right on boundary)
        acc = 0
        kf_idx = None
        fallback_kf = None
        for i in range(len(items) - 1, -1, -1):
            acc += len(items[i][3])
            if items[i][2]:
                if fallback_kf is None:
                    fallback_kf = i
                if acc >= 14_000:
                    kf_idx = i
                    break
            if acc > 420_000:
                break
        pick = kf_idx if kf_idx is not None else fallback_kf
        hdr = list((self._session_pat_pmt.get(cur_sid) or self._pat_pmt)[:2])
        if pick is not None:
            tail = [it[3] for it in items[pick:]]
            # Bound queue seed cleanly to <= 96 items so live edge stays < 0.8s behind
            return hdr + tail[-96:]
        return hdr + list(self._fast_ring)[-48:]

    def subscribe(self) -> asyncio.Queue[bytes | None]:
        q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=160)
        for ch in self._latest_idr_seed():
            with suppress(asyncio.QueueFull):
                q.put_nowait(ch)
        self.subscribers.add(q)
        self._empty_since = None
        self._ensure_running()
        return q

    def unsubscribe(self, q: asyncio.Queue[bytes | None]) -> None:
        self.subscribers.discard(q)
        if not self.subscribers and not self.is_warm():
            self._empty_since = time.monotonic()

    def _ensure_running(self) -> None:
        if self.is_running():
            return
        self._stop_req.clear()
        self._first_chunk.clear()
        self._last_error = None
        self._fast_ring.clear()
        self._fast_bytes = 0
        self._pat_pmt.clear()
        self._session_started_at = time.monotonic()
        self._task = self.hass.async_create_task(self._run_loop())

    def _broadcast(self, payload: bytes) -> None:
        now = time.monotonic()
        self._last_chunk_ts = now
        sid = self._session_seq
        sp = self._session_pat_pmt.setdefault(sid, [])
        if len(self._pat_pmt) < 4 or len(sp) < 4:
            psi = _psi_packets(payload)
            if psi and len(self._pat_pmt) < 4:
                self._pat_pmt.append(psi)
            if psi and len(sp) < 4:
                sp.append(psi)

        # Fast-joiner ring (~260 KB -> ~2.5s -> instant go2rtc H.264 SPS/PPS lock!)
        self._fast_ring.append(payload)
        self._fast_bytes += len(payload)
        while self._fast_bytes > 260_000 and len(self._fast_ring) > 1:
            self._fast_bytes -= len(self._fast_ring.popleft())

        # Full 30-second session-tagged pre-roll ring for exact seekable +faststart MP4 clips!
        has_kf = _chunk_has_keyframe(payload)
        self._preroll.append((now, sid, has_kf, payload))
        self._preroll_bytes += len(payload)
        cutoff = now - PREROLL_SECONDS
        while len(self._preroll) > 2 and (self._preroll_bytes > PREROLL_MAX_BYTES or self._preroll[0][0] < cutoff):
            _, old_sid, _, old = self._preroll.popleft()
            self._preroll_bytes -= len(old)
            if self._preroll and self._preroll[0][1] != old_sid:
                self._session_pat_pmt.pop(old_sid, None)

        if not self._first_chunk.is_set():
            self._first_chunk.set()
        for q in list(self.subscribers):
            if q.full():
                with suppress(asyncio.QueueEmpty):
                    q.get_nowait()
            with suppress(asyncio.QueueFull):
                q.put_nowait(payload)

        # Background refresh of in-memory JPEG thumbnail every 25s while streaming (0 extra Blink traffic)
        if not self._snap_busy and self._fast_bytes >= 140_000 and (now - self.last_jpg_ts > 25.0):
            self._snap_busy = True
            sample = b"".join(self._pat_pmt[:2]) + b"".join(self._fast_ring)
            self.hass.async_create_task(self._decode_jpg_bg(sample))

    @staticmethod
    def _extract_last_jpeg(buf: bytes) -> bytes | None:
        if not buf or len(buf) < 4096:
            return None
        end = buf.rfind(b"\xff\xd9")
        while end > 0:
            start = buf.rfind(b"\xff\xd8", 0, end)
            if start < 0:
                break
            cand = buf[start : end + 2]
            if len(cand) >= 4096:
                return cand
            end = buf.rfind(b"\xff\xd9", 0, start)
        return None

    async def _decode_jpg_bytes(self, ts_bytes: bytes, newest: bool = True) -> bytes | None:
        if len(ts_bytes) < 20_000:
            return None
        try:
            vf_args = ["-vf", "fps=2"] if newest else ["-frames:v", "1"]
            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "quiet",
                "-fflags", "+discardcorrupt",
                "-analyzeduration", "3000000", "-probesize", "2000000",
                "-f", "mpegts", "-i", "pipe:0",
                *vf_args, "-q:v", "3",
                "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await asyncio.wait_for(proc.communicate(ts_bytes), timeout=6)
            last_jpg = self._extract_last_jpeg(out)
            if last_jpg:
                return last_jpg
            if newest:
                return await self._decode_jpg_bytes(ts_bytes, newest=False)
        except Exception:
            pass
        return None

    async def _decode_jpg_bg(self, ts_bytes: bytes) -> None:
        try:
            out = await self._decode_jpg_bytes(ts_bytes)
            if out:
                self.last_jpg = out
                self.last_jpg_ts = time.monotonic()
        finally:
            self._snap_busy = False

    async def grab_fresh_frame(self) -> bytes | None:
        """Decode the newest live frame straight from the active RAM ring (~50 ms, zero Blink API call)."""
        if time.monotonic() - self._last_chunk_ts > 12.0 or self._fast_bytes < 40_000:
            return None
        sample = b"".join(self._pat_pmt[:2]) + b"".join(self._fast_ring)
        out = await self._decode_jpg_bytes(sample)
        if out:
            self.last_jpg = out
            self.last_jpg_ts = time.monotonic()
        return out

    def preroll_duration_sec(self) -> float:
        if len(self._preroll) < 2:
            return 0.0
        return round(max(0.0, self._preroll[-1][0] - self._preroll[0][0]), 1)

    async def _remux_ts_to_mp4(self, ts_bytes: bytes, out_path: str) -> float:
        """Zero-reencode MPEG-TS -> standard seekable +faststart MP4; returns duration in seconds."""
        if len(ts_bytes) < 24_000:
            return 0.0
        ts_path = out_path + ".ts"
        with open(ts_path, "wb") as f:
            f.write(ts_bytes)
        try:
            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-fflags", "+genpts+discardcorrupt",
                "-analyzeduration", "5000000", "-probesize", "3000000",
                "-f", "mpegts", "-i", ts_path,
                "-map", "0:v:0", "-c:v", "copy", "-an",
                "-avoid_negative_ts", "make_zero",
                "-movflags", "+faststart",
                out_path,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            _, err = await asyncio.wait_for(proc.communicate(), timeout=14)
            if proc.returncode != 0 or not os.path.exists(out_path) or os.path.getsize(out_path) < 8192:
                if err:
                    _LOGGER.debug("remux failed for %s: %s", self.entity_id, err.decode(errors="ignore")[:200])
                return 0.0
            pr = await asyncio.create_subprocess_exec(
                "/usr/bin/ffprobe", "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                out_path,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            dout, _ = await asyncio.wait_for(pr.communicate(), timeout=4)
            try:
                dur = float(dout.decode().strip())
                return dur if 0.0 < dur < 300.0 else 0.0
            except Exception:
                return 0.0
        finally:
            with suppress(Exception):
                os.remove(ts_path)

    async def export_preroll_mp4(
        self,
        pre_sec: float = 15.0,
        post_sec: float = 0.0,
        min_sec: float = 0.0,
        autostart: bool = False,
    ) -> tuple[bytes, float, float] | None:
        """Export a rock-solid seekable +faststart MP4 clip from RAM pre-roll (+ optional post_sec live tail).
        Splits & concatenates cleanly across IMMIS auto-renew PTS resets, trims to first keyframe,
        and verifies real duration via ffprobe. Returns (mp4_bytes, trigger_offset_sec, duration_sec).
        """
        hold_q: asyncio.Queue[bytes | None] | None = None
        if autostart and not self.is_running():
            hold_q = self.subscribe()
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._first_chunk.wait(), timeout=14.0)
        elif self.is_running() and (post_sec > 0 or min_sec > 0):
            hold_q = asyncio.Queue(maxsize=4)
            self.subscribers.add(hold_q)

        try:
            trigger_mono = time.monotonic()
            avail_pre = self.preroll_duration_sec()
            extra_for_min = max(0.0, min(10.0, min_sec - avail_pre)) if min_sec > 0 else 0.0
            wait_s = min(12.0, max(post_sec, extra_for_min))
            if wait_s > 0 and self.is_running():
                await asyncio.sleep(wait_s)
        finally:
            if hold_q is not None:
                self.unsubscribe(hold_q)

        if self._preroll_bytes < 32_000 or len(self._preroll) < 2:
            return None

        cutoff = trigger_mono - max(3.0, min(25.0, pre_sec))
        soft_cutoff = cutoff - 3.0
        all_items = list(self._preroll)
        selected = [it for it in all_items if it[0] >= soft_cutoff]
        if len(selected) < 2:
            selected = all_items
        if len(selected) < 2:
            return None

        groups: list[tuple[int, list[tuple[float, int, bool, bytes]]]] = []
        for it in selected:
            sid = it[1]
            if not groups or groups[-1][0] != sid:
                groups.append((sid, [it]))
            else:
                groups[-1][1].append(it)

        tmpdir = tempfile.mkdtemp(prefix="dari_clip_")
        try:
            seg_files: list[tuple[str, float, float]] = []
            for gi, (sid, chunk_list) in enumerate(groups):
                kf_idx = None
                for i, (ts, _, hkf, _) in enumerate(chunk_list):
                    if hkf and ts >= cutoff - 2.5:
                        kf_idx = i
                        if ts >= cutoff:
                            break
                if kf_idx is None:
                    for i, (_, _, hkf, _) in enumerate(chunk_list):
                        if hkf:
                            kf_idx = i
                            break
                trimmed = chunk_list[kf_idx:] if kf_idx is not None else chunk_list
                if len(trimmed) < 2:
                    continue
                hdr = self._session_pat_pmt.get(sid) or self._pat_pmt
                ts_raw = b"".join(hdr[:2]) + b"".join(b for (_, _, _, b) in trimmed)
                seg_path = os.path.join(tmpdir, f"seg_{gi}.mp4")
                dur = await self._remux_ts_to_mp4(ts_raw, seg_path)
                if dur >= 0.6:
                    seg_files.append((seg_path, trimmed[0][0], dur))

            if not seg_files:
                return None

            final_path = seg_files[0][0]
            total_dur = seg_files[0][2]
            first_ts = seg_files[0][1]

            if len(seg_files) > 1:
                list_path = os.path.join(tmpdir, "list.txt")
                with open(list_path, "w", encoding="utf-8") as lf:
                    for sp, _, _ in seg_files:
                        lf.write(f"file '{sp}'\n")
                merged = os.path.join(tmpdir, "merged.mp4")
                proc = await asyncio.create_subprocess_exec(
                    "/usr/bin/ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "concat", "-safe", "0", "-i", list_path,
                    "-c", "copy", "-movflags", "+faststart", merged,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await asyncio.wait_for(proc.communicate(), timeout=12)
                if proc.returncode == 0 and os.path.exists(merged) and os.path.getsize(merged) >= 8192:
                    final_path = merged
                    total_dur = sum(d for (_, _, d) in seg_files)
                else:
                    best = max(seg_files, key=lambda x: x[2])
                    final_path, first_ts, total_dur = best

            if total_dur < 0.8:
                return None
            with open(final_path, "rb") as rf:
                out = rf.read()
            if len(out) < 8192 or out[4:8] != b"ftyp":
                return None
            actual_pre = round(max(0.0, min(total_dur, trigger_mono - first_ts)), 1)
            return (out, actual_pre, round(total_dur, 1))
        except Exception as err:
            _LOGGER.debug("export_preroll_mp4 error for %s: %s", self.entity_id, err)
            return None
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _idle_expired(self) -> bool:
        if self.is_warm():
            return False
        linger = LINGER_WIRED_SEC if self.is_wired else LINGER_SEC
        return (
            not self.subscribers
            and self._empty_since is not None
            and (time.monotonic() - self._empty_since) >= linger
        )

    async def _request_liveview_staggered(self, cam, blink):
        is_mini = (getattr(cam, "camera_type", "") or "").lower() in ("mini", "owl")
        self.is_wired = is_mini or (getattr(cam, "battery", None) is None)
        key = f"mini:{cam.camera_id}" if is_mini else f"net:{cam.network_id}"
        lock = _NET_START_LOCKS.setdefault(key, asyncio.Lock())
        async with lock:
            # Release any idle lingering sibling on the same Sync Module for instant camera switches
            if not is_mini:
                freed = False
                for other_eid, other_hub in list(_HUBS.items()):
                    if (
                        other_eid != self.entity_id
                        and not other_hub.subscribers
                        and not other_hub.is_warm()
                        and other_hub.is_running()
                    ):
                        other_hub._stop_req.set()
                        freed = True
                if freed:
                    await asyncio.sleep(0.35)
            last = _NET_LAST_START.get(key, 0.0)
            wait = STAGGER_GAP_SEC - (time.monotonic() - last)
            if wait > 0:
                await asyncio.sleep(wait)
            resp = None
            retry_delays = (1.2, 1.8, 2.2, 2.5)
            for attempt in range(len(retry_delays) + 1):
                resp = await blink_api.request_camera_liveview(
                    blink, cam.network_id, cam.camera_id, camera_type=cam.camera_type
                )
                _NET_LAST_START[key] = time.monotonic()
                if isinstance(resp, dict) and str(resp.get("server", "")).startswith("immis://"):
                    return resp
                code = resp.get("code") if isinstance(resp, dict) else None
                msg = str(resp.get("message", "")) if isinstance(resp, dict) else str(resp)
                if (code == 307 or "busy" in msg.lower()) and attempt < len(retry_delays):
                    await asyncio.sleep(retry_delays[attempt])
                    if self._idle_expired() or self._stop_req.is_set():
                        return resp
                    continue
                return resp
            return resp

    async def _run_loop(self) -> None:
        failures = 0
        try:
            while not self._stop_req.is_set():
                if self._idle_expired():
                    break
                if not self.is_warm() and (time.monotonic() - self._session_started_at > MAX_CONTINUOUS_SEC):
                    break

                cam, blink = _find_blink_camera(self.hass, self.entity_id)
                if not cam or not blink:
                    self._last_error = "Caméra Blink introuvable"
                    break
                if getattr(cam, "online", True) is False:
                    self._last_error = "Caméra Blink hors ligne"
                    if self.is_warm():
                        await asyncio.sleep(45.0)
                        continue
                    break

                try:
                    resp = await self._request_liveview_staggered(cam, blink)
                except Exception as err:
                    self._last_error = f"Erreur API Blink: {err}"
                    failures += 1
                    if not self.is_warm() and (failures >= 3 or not self.subscribers):
                        break
                    await asyncio.sleep(min(30.0, 4.0 * failures))
                    continue

                server_url = resp.get("server", "") if isinstance(resp, dict) else ""
                command_id = resp.get("command_id") if isinstance(resp, dict) else None
                poll_iv = max(3, int(resp.get("polling_interval", 3) or 3)) if isinstance(resp, dict) else 3
                if not server_url.startswith("immis://"):
                    self._last_error = (resp.get("message") if isinstance(resp, dict) else None) or "Liveview Blink occupé"
                    failures += 1
                    if not self.is_warm() and (failures >= 2 or not self.subscribers):
                        break
                    await asyncio.sleep(min(25.0, 4.0 * failures))
                    continue

                got_bytes = await self._pump_single_immi(cam, blink, server_url, command_id, poll_iv)
                if got_bytes > 8192:
                    failures = 0
                else:
                    failures += 1
                    if not self.is_warm() and failures >= 3:
                        self._last_error = "Aucun flux vidéo reçu de Blink"
                        break

                if self._stop_req.is_set() or self._idle_expired() or (not self.subscribers and not self.is_warm()):
                    break
                # Gentle pause before seamlessly chaining next IMMIS window
                await asyncio.sleep(1.5 if self.subscribers else 4.0)
        finally:
            self._first_chunk.set()
            for q in list(self.subscribers):
                with suppress(asyncio.QueueFull):
                    q.put_nowait(None)

    async def _pump_single_immi(self, cam, blink, server_url: str, command_id, poll_iv: int) -> int:
        target = urllib.parse.urlparse(server_url)
        host = target.hostname
        port = target.port or 443
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE

        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection(host, port, ssl=ssl_ctx), timeout=14
            )
        except Exception as err:
            self._last_error = f"Connexion IMMIS impossible: {err}"
            self.hass.async_create_task(_quiet_command_done(blink, cam.network_id, command_id))
            return 0

        writer.write(_build_immi_auth_header(getattr(cam, "serial", ""), target))
        await writer.drain()

        end_ev = asyncio.Event()
        total_bytes = 0
        self._session_seq += 1
        self._pat_pmt.clear()

        async def recv_loop():
            nonlocal total_bytes
            try:
                while not end_ev.is_set() and not self._stop_req.is_set():
                    if self._idle_expired():
                        break
                    hdr = await asyncio.wait_for(reader.readexactly(9), timeout=16)
                    msgtype = hdr[0]
                    plen = int.from_bytes(hdr[5:9], "big")
                    if plen <= 0:
                        continue
                    if plen > 2_000_000:
                        break
                    payload = await asyncio.wait_for(reader.readexactly(plen), timeout=16)
                    if msgtype == 0x00 and payload and payload[0] == 0x47:
                        total_bytes += len(payload)
                        self._broadcast(payload)
            except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError, ssl.SSLError, asyncio.CancelledError):
                pass
            finally:
                end_ev.set()

        async def ka_loop():
            tick = 0
            seq = 0
            try:
                while not end_ev.is_set() and not self._stop_req.is_set():
                    if self._idle_expired():
                        end_ev.set()
                        return
                    if tick % 10 == 0:
                        seq += 1
                        writer.write(bytes([0x0A]) + seq.to_bytes(4, "big") + bytes(4))
                    writer.write(LATENCY_PKT)
                    await writer.drain()
                    tick += 1
                    await asyncio.sleep(1)
            except Exception:
                end_ev.set()

        async def poll_loop():
            try:
                await asyncio.sleep(poll_iv)
                while not end_ev.is_set() and not self._stop_req.is_set() and command_id:
                    st = await blink_api.request_command_status(blink, cam.network_id, command_id)
                    if isinstance(st, dict):
                        if st.get("complete") is True:
                            end_ev.set()
                            return
                        for cmd in st.get("commands", []) or []:
                            if cmd.get("id") == command_id and cmd.get("state_condition") in ("done", "error", "failed"):
                                end_ev.set()
                                return
                    await asyncio.sleep(poll_iv)
            except Exception:
                pass

        tasks = [
            asyncio.create_task(recv_loop()),
            asyncio.create_task(ka_loop()),
            asyncio.create_task(poll_loop()),
        ]
        try:
            await end_ev.wait()
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            with suppress(Exception):
                writer.close()
            self.hass.async_create_task(_quiet_command_done(blink, cam.network_id, command_id))
        return total_bytes


def _get_hub(hass: HomeAssistant, entity_id: str) -> BlinkCameraHub:
    hub = _HUBS.get(entity_id)
    if hub is None:
        hub = BlinkCameraHub(hass, entity_id)
        _HUBS[entity_id] = hub
    return hub


def _patch_blink_coordinators(hass: HomeAssistant) -> list[dict]:
    """Fix blinkpy Local Storage bugs at runtime without modifying HA core/site-packages:
    1. Blink Sync Module 2 firmware strips non-ASCII bytes from camera names in USB manifests
       (e.g. 'Façade ' -> 'Faade', 'Intérieur ' -> 'Intrieur'), while blinkpy's to_alphanumeric()
       uses Unicode \\W+ (keeping 'ç'/'é'), causing 100% of accented-camera clips & PIR motion
       events to be silently dropped. Register ASCII-stripped & ASCII-folded aliases in _names_table.
    2. Lower Blink coordinator update_interval from HA's hardcoded 300s to 180s (community-safe).
    """
    summary: list[dict] = []
    target_interval = timedelta(seconds=BLINK_POLL_INTERVAL_SEC)
    for entry in hass.config_entries.async_entries("blink"):
        coord = getattr(entry, "runtime_data", None)
        blink = getattr(coord, "api", None)
        if not coord or not blink:
            continue
        cur_iv = getattr(coord, "update_interval", None)
        if cur_iv != target_interval:
            coord.update_interval = target_interval
            _LOGGER.info(
                "Dari Blink Live: adjusted Blink coordinator poll interval %s -> %ss",
                cur_iv,
                BLINK_POLL_INTERVAL_SEC,
            )
        sync_map = getattr(blink, "sync", None) or {}
        for sname, sm in sync_map.items():
            table = getattr(sm, "_names_table", None)
            cams = getattr(sm, "cameras", None) or {}
            added: list[str] = []
            if isinstance(table, dict):
                for cam_name in list(cams.keys()):
                    ascii_stripped = re.sub(r"[^A-Za-z0-9]+", "", cam_name)
                    ascii_folded = re.sub(
                        r"[^A-Za-z0-9]+",
                        "",
                        unicodedata.normalize("NFKD", cam_name).encode("ascii", "ignore").decode("ascii"),
                    )
                    for alias in (ascii_stripped, ascii_folded):
                        if alias and alias not in table:
                            table[alias] = cam_name
                            added.append(f"{alias}->{cam_name}")
            if added:
                _LOGGER.info(
                    "Dari Blink Live: patched Sync Module %s _names_table aliases: %s",
                    sname,
                    ", ".join(added),
                )
                if getattr(sm, "local_storage", False):
                    async def _refresh_manifest_once(_sm=sm, _sname=sname):
                        await asyncio.sleep(2.0)
                        with suppress(Exception):
                            await _sm.update_local_storage_manifest()
                            _ls = getattr(_sm, "_local_storage", None) or {}
                            _m = _ls.get("manifest")
                            _LOGGER.info(
                                "Dari Blink Live: Sync Module %s manifest synced (%d clips indexed)",
                                _sname,
                                len(_m) if _m is not None else 0,
                            )
                    hass.async_create_task(_refresh_manifest_once())
            ls = getattr(sm, "_local_storage", None) or {}
            manifest = ls.get("manifest")
            summary.append({
                "name": sname,
                "network_id": getattr(sm, "network_id", None),
                "local_storage": bool(getattr(sm, "local_storage", False)),
                "manifest_clips": len(manifest) if manifest is not None else 0,
                "names_table": dict(table) if isinstance(table, dict) else {},
                "poll_interval_sec": int(coord.update_interval.total_seconds()) if getattr(coord, "update_interval", None) else None,
            })
    return summary


def _is_valid_mp4(data: bytes | bytearray | None) -> bool:
    return isinstance(data, (bytes, bytearray)) and len(data) >= 8192 and data[4:8] == b"ftyp"


class DariBlinkStatusView(HomeAssistantView):
    url = "/api/dari_blink_live/status"
    name = "api:dari_blink_live:status"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        sync_modules = _patch_blink_coordinators(hass)
        cams = []
        for entry in hass.config_entries.async_entries("blink"):
            coord = getattr(entry, "runtime_data", None)
            blink = getattr(coord, "api", None)
            if blink and getattr(blink, "cameras", None):
                for k, c in blink.cameras.items():
                    cams.append({
                        "name": k.strip(),
                        "type": getattr(c, "camera_type", None),
                        "online": getattr(c, "online", None),
                        "wired": (getattr(c, "camera_type", "") or "").lower() in ("mini", "owl") or getattr(c, "battery", None) is None,
                        "network_id": getattr(c, "network_id", None),
                        "last_record": getattr(c, "last_record", None),
                        "cached_video_bytes": len(getattr(c, "_cached_video", None) or b""),
                    })
        active = {
            eid: {
                "viewers": len(h.subscribers),
                "warm": h.is_warm(),
                "preroll_kb": h._preroll_bytes // 1024,
                "preroll_sec": h.preroll_duration_sec(),
                "uptime_sec": round(max(0.0, time.monotonic() - h._session_started_at), 1) if h._session_started_at > 0 else 0.0,
            }
            for eid, h in _HUBS.items()
            if h.is_running()
        }
        return web.json_response({
            "ok": True,
            "cameras": cams,
            "sync_modules": sync_modules,
            "active": active,
            "warm": sorted(_WARM_TARGETS),
        })


class DariBlinkUsbClipView(HomeAssistantView):
    """Serve the real Blink Sync Module 2 USB (or Cloud) event MP4 directly from HA's blinkpy cache,
    avoiding extra Blink API hits and verifying a valid MP4 container (ftyp)."""
    url = r"/api/dari_blink_live/{entity_id:camera\.[a-zA-Z0-9_]+}.usb.mp4"
    name = "api:dari_blink_live:usb_clip"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        _patch_blink_coordinators(hass)
        cam, blink = _find_blink_camera(hass, entity_id)
        if not cam or not blink:
            return web.Response(status=404)

        allow_manifest_fetch = request.query.get("latest", "0") == "1"
        force_refresh = request.query.get("refresh", "0") == "1"
        since_ts: float | None = None
        since_raw = (request.query.get("since", "") or "").strip()
        if since_raw:
            with suppress(ValueError):
                since_ts = float(since_raw)

        last_rec_ts = _parse_iso_ts(getattr(cam, "last_record", None))
        cache_fresh = since_ts is None or (last_rec_ts is not None and last_rec_ts >= since_ts)

        # 1. Instant path: blinkpy already downloaded a fresh MP4 into _cached_video!
        cached = getattr(cam, "_cached_video", None)
        if cache_fresh and _is_valid_mp4(cached):
            return web.Response(
                body=bytes(cached),
                content_type="video/mp4",
                headers={
                    "Cache-Control": "no-store",
                    "X-Clip-Source": "cache",
                    "X-Clip-Time": str(getattr(cam, "last_record", "") or ""),
                },
            )

        # 2. If blinkpy knows a fresh cam.clip URL, fetch it directly with HTTP 200 + ftyp validation
        if cache_fresh and getattr(cam, "clip", None):
            with suppress(Exception):
                resp = await cam.get_video_clip()
                if resp is not None and getattr(resp, "status", 0) == 200:
                    data = await resp.read()
                    if _is_valid_mp4(data):
                        cam._cached_video = data
                        return web.Response(
                            body=data,
                            content_type="video/mp4",
                            headers={
                                "Cache-Control": "no-store",
                                "X-Clip-Source": "clip_url",
                                "X-Clip-Time": str(getattr(cam, "last_record", "") or ""),
                            },
                        )

        # 3. On-demand fetch from Sync Module 2 USB manifest (?latest=1 or ?refresh=1&since=<unix_ts>)
        sm = getattr(cam, "sync", None)
        if (allow_manifest_fetch or force_refresh or since_ts is not None) and sm and getattr(sm, "local_storage", False):
            cam_clean = (getattr(cam, "name", "") or "").strip()

            def _find_matching():
                _ls = getattr(sm, "_local_storage", None) or {}
                _m = _ls.get("manifest")
                if not _m:
                    return None, _ls
                if since_ts is not None:
                    cands = []
                    for _it in _m:
                        if _it.name == cam.name or (_it.name or "").strip() == cam_clean:
                            ts = _parse_iso_ts(getattr(_it, "created_at", None))
                            if ts is not None and ts >= since_ts:
                                cands.append((ts, _it))
                    if not cands:
                        return None, _ls
                    # Pick the clip closest to the triggering event (since_ts + 20s) so back-to-back events
                    # each receive their own authentic clip instead of colliding on the very latest one.
                    target_t = since_ts + 20.0
                    cands.sort(key=lambda pair: abs(pair[0] - target_t))
                    return cands[0][1], _ls
                for _it in reversed(_m):
                    if _it.name == cam.name or (_it.name or "").strip() == cam_clean:
                        return _it, _ls
                return None, _ls

            target_item, ls = _find_matching()
            if target_item is None:
                net_id = getattr(sm, "network_id", None)
                # Never collide with an active user LiveView on this Sync Module (avoids 307 stalls on both sides!)
                for other_eid, other_hub in list(_HUBS.items()):
                    if other_hub.subscribers and other_hub.is_running():
                        oc, _ = _find_blink_camera(hass, other_eid)
                        if net_id is None or (oc is not None and getattr(oc, "network_id", None) == net_id):
                            return web.Response(status=503, headers={"Retry-After": "8"})
                net_key = str(net_id or getattr(sm, "name", "default"))
                lock = _MANIFEST_LOCKS.setdefault(net_key, asyncio.Lock())
                async with lock:
                    target_item, ls = _find_matching()
                    if target_item is None and (time.monotonic() - _MANIFEST_LAST_REFRESH.get(net_key, 0.0) >= 5.0):
                        with suppress(Exception):
                            await sm.update_local_storage_manifest()
                            _MANIFEST_LAST_REFRESH[net_key] = time.monotonic()
                        target_item, ls = _find_matching()
            if target_item is not None:
                manifest_id = ls.get("last_manifest_id")
                with suppress(Exception):
                    await target_item.prepare_download(blink)
                    clip_url = blink.urls.base_url + target_item.url(manifest_id)
                    for attempt in range(4):
                        resp = await blink_api.http_get(blink, url=clip_url, stream=True, json=False)
                        if resp is not None and getattr(resp, "status", 0) == 200:
                            data = await resp.read()
                            if _is_valid_mp4(data):
                                cam._cached_video = data
                                return web.Response(
                                    body=data,
                                    content_type="video/mp4",
                                    headers={
                                        "Cache-Control": "no-store",
                                        "X-Clip-Source": "usb_manifest",
                                        "X-Clip-Time": target_item.created_at.isoformat(),
                                    },
                                )
                        await asyncio.sleep(2.0 + attempt * 1.5)

        return web.Response(status=404)


class DariBlinkWarmView(HomeAssistantView):
    """Sync the set of wired `always_on` Blink cameras kept warm in RAM for 0.2s live & continuous YOLOX AI."""
    url = "/api/dari_blink_live/warm"
    name = "api:dari_blink_live:warm"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "invalid json"}, status=400)
        wanted = {str(e) for e in (body.get("entities") or []) if str(e).startswith("camera.")}
        removed = _WARM_TARGETS - wanted
        _WARM_TARGETS.clear()
        _WARM_TARGETS.update(wanted)
        for eid in removed:
            h = _HUBS.get(eid)
            if h and not h.subscribers:
                h._empty_since = 0.0
                h._stop_req.set()
        for eid in wanted:
            cam, _ = _find_blink_camera(hass, eid)
            if cam and getattr(cam, "online", True) is not False:
                _get_hub(hass, eid).ensure_warm()
        return web.json_response({"ok": True, "warm": sorted(_WARM_TARGETS)})


class DariBlinkSnapView(HomeAssistantView):
    url = r"/api/dari_blink_live/{entity_id:camera\.[a-zA-Z0-9_]+}.jpg"
    name = "api:dari_blink_live:snap"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.Response:
        hub = _HUBS.get(entity_id)
        if hub and hub.last_jpg:
            return web.Response(body=hub.last_jpg, content_type="image/jpeg", headers={"Cache-Control": "no-store"})
        return web.Response(status=404)


class DariBlinkFrameView(HomeAssistantView):
    """Decode the very latest live keyframe straight from the active RAM ring (~50 ms, zero Blink API call)."""
    url = r"/api/dari_blink_live/{entity_id:camera\.[a-zA-Z0-9_]+}.frame.jpg"
    name = "api:dari_blink_live:frame"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.Response:
        hub = _HUBS.get(entity_id)
        if not hub or not hub.is_running():
            return web.Response(status=404)
        jpg = await hub.grab_fresh_frame()
        if not jpg:
            return web.Response(status=404)
        return web.Response(body=jpg, content_type="image/jpeg", headers={"Cache-Control": "no-store"})


class DariBlinkClipView(HomeAssistantView):
    """Export an exact zero-reencode MP4 from the 18s RAM pre-roll buffer (+ optional post_sec live tail)."""
    url = r"/api/dari_blink_live/{entity_id:camera\.[a-zA-Z0-9_]+}.clip.mp4"
    name = "api:dari_blink_live:clip"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        autostart = request.query.get("autostart", "0") == "1"
        hub = _HUBS.get(entity_id)
        if not hub or (not hub.is_running() and not autostart):
            if not autostart:
                return web.Response(status=404)
            cam, _ = _find_blink_camera(hass, entity_id)
            if not cam or getattr(cam, "online", True) is False:
                return web.Response(status=404)
            hub = _get_hub(hass, entity_id)
        try:
            pre_sec = max(3.0, min(25.0, float(request.query.get("pre_sec", "15"))))
            post_sec = max(0.0, min(10.0, float(request.query.get("post_sec", "0"))))
            min_sec = max(0.0, min(15.0, float(request.query.get("min_sec", "0"))))
        except ValueError:
            pre_sec, post_sec, min_sec = 15.0, 0.0, 0.0
        res = await hub.export_preroll_mp4(pre_sec=pre_sec, post_sec=post_sec, min_sec=min_sec, autostart=autostart)
        if not res:
            return web.Response(status=404)
        mp4, trig_off, dur_s = res
        return web.Response(
            body=mp4,
            content_type="video/mp4",
            headers={
                "Cache-Control": "no-store",
                "X-Trigger-Offset-Sec": f"{trig_off:.1f}",
                "X-Clip-Duration-Sec": f"{dur_s:.1f}",
            },
        )


class DariBlinkStreamView(HomeAssistantView):
    url = r"/api/dari_blink_live/{entity_id:camera\.[a-zA-Z0-9_]+}.{fmt:(mp4|ts|mjpeg)}"
    name = "api:dari_blink_live:stream"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str, fmt: str) -> web.StreamResponse:
        hass: HomeAssistant = request.app["hass"]
        if not entity_id.startswith("camera."):
            return web.json_response({"error": "invalid entity_id"}, status=400)
        cam, blink = _find_blink_camera(hass, entity_id)
        if not cam or not blink:
            return web.json_response({"error": "Caméra Blink introuvable"}, status=404)
        if getattr(cam, "online", True) is False:
            return web.json_response({"error": "Caméra Blink hors ligne"}, status=503)

        hub = _get_hub(hass, entity_id)
        q = hub.subscribe()
        try:
            if q.empty() and not hub._first_chunk.is_set():
                with suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(hub._first_chunk.wait(), timeout=20)
                if q.empty() and hub._last_error:
                    return web.json_response({"error": hub._last_error}, status=502)

            qual = (request.query.get("q", "hd") or "hd").strip().lower()
            if fmt == "ts" and qual not in ("sd", "eco"):
                resp = web.StreamResponse(
                    status=200,
                    headers={"Content-Type": "video/mp2t", "Cache-Control": "no-store, no-cache, must-revalidate"},
                )
                await resp.prepare(request)
                try:
                    while True:
                        chunk = await asyncio.wait_for(q.get(), timeout=35)
                        if chunk is None:
                            break
                        await resp.write(chunk)
                except (asyncio.TimeoutError, ConnectionResetError, ConnectionError, asyncio.CancelledError):
                    pass
                with suppress(Exception):
                    await resp.write_eof()
                return resp

            if fmt == "ts" and qual in ("sd", "eco"):
                ctype = "video/mp2t"
                if qual == "eco":
                    ff_args = [
                        "-map", "0:v:0", "-vf", "scale=-2:360", "-r", "12",
                        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                        "-profile:v", "baseline", "-b:v", "160k", "-maxrate", "220k", "-bufsize", "160k",
                        "-g", "12", "-keyint_min", "12", "-an",
                        "-f", "mpegts", "-mpegts_flags", "+resend_headers", "pipe:1",
                    ]
                else:
                    ff_args = [
                        "-map", "0:v:0", "-vf", "scale=-2:480", "-r", "18",
                        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                        "-profile:v", "main", "-b:v", "360k", "-maxrate", "480k", "-bufsize", "360k",
                        "-g", "18", "-keyint_min", "18", "-an",
                        "-f", "mpegts", "-mpegts_flags", "+resend_headers", "pipe:1",
                    ]
            elif fmt == "mp4":
                ctype = "video/mp4"
                ff_args = [
                    "-map", "0:v:0", "-c:v", "copy", "-an",
                    "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "pipe:1",
                ]
            else:
                ctype = "multipart/x-mixed-replace; boundary=dari"
                ff_args = [
                    "-map", "0:v:0", "-vf", "fps=10", "-c:v", "mjpeg", "-q:v", "5",
                    "-f", "mpjpeg", "-boundary_tag", "dari", "pipe:1",
                ]

            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "error",
                "-fflags", "+nobuffer+genpts+igndts+discardcorrupt", "-flags", "low_delay",
                "-analyzeduration", "600000" if fmt == "ts" else "5000000",
                "-probesize", "400000" if fmt == "ts" else "3000000",
                "-f", "mpegts", "-i", "pipe:0", *ff_args,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            resp = web.StreamResponse(
                status=200,
                headers={"Content-Type": ctype, "Cache-Control": "no-store, no-cache, must-revalidate"},
            )
            prepared = False
            done = asyncio.Event()

            async def feed_in():
                assert proc.stdin is not None
                try:
                    while not done.is_set():
                        chunk = await asyncio.wait_for(q.get(), timeout=35)
                        if chunk is None:
                            break
                        proc.stdin.write(chunk)
                        await proc.stdin.drain()
                except (asyncio.TimeoutError, BrokenPipeError, ConnectionResetError, ConnectionError, asyncio.CancelledError):
                    pass
                finally:
                    with suppress(Exception):
                        proc.stdin.close()

            async def pump_out():
                nonlocal prepared
                assert proc.stdout is not None
                try:
                    while not done.is_set():
                        data = await proc.stdout.read(16384)
                        if not data:
                            break
                        if not prepared:
                            await resp.prepare(request)
                            prepared = True
                        await resp.write(data)
                except (ConnectionResetError, ConnectionError, asyncio.CancelledError):
                    pass
                finally:
                    done.set()

            t_in = asyncio.create_task(feed_in())
            t_out = asyncio.create_task(pump_out())
            try:
                await t_out
            finally:
                done.set()
                t_in.cancel()
                with suppress(Exception):
                    await asyncio.gather(t_in, return_exceptions=True)
                if proc.returncode is None:
                    with suppress(Exception):
                        proc.kill()
                with suppress(Exception):
                    await proc.wait()

            if not prepared:
                return web.json_response({"error": hub._last_error or "Flux Blink vide"}, status=502)
            with suppress(Exception):
                await resp.write_eof()
            return resp
        finally:
            hub.unsubscribe(q)


def _find_blink_sync(hass: HomeAssistant, entity_id: str):
    st = hass.states.get(entity_id)
    want_net = st.attributes.get("network_id") if st else None
    want_name = (st.attributes.get("name") or "").strip().lower() if st else ""
    slug = entity_id.removeprefix("alarm_control_panel.").removeprefix("blink_").strip().lower()
    for entry in hass.config_entries.async_entries("blink"):
        coord = getattr(entry, "runtime_data", None)
        blink = getattr(coord, "api", None)
        if not blink or not getattr(blink, "sync", None):
            continue
        for sname, sm in blink.sync.items():
            if want_net is not None and getattr(sm, "network_id", None) == want_net:
                return coord, blink, sm
            if want_name and sname.strip().lower() == want_name:
                return coord, blink, sm
            norm = "".join(ch if ch.isalnum() else "_" for ch in sname.strip().lower()).strip("_")
            if norm == slug:
                return coord, blink, sm
    return None, None, None


class DariBlinkArmView(HomeAssistantView):
    """Reliable Blink Sync Module arm/disarm: pauses conflicting liveviews on the same network_id,
    retries 307 System is busy, and verifies the REAL confirmed Blink state (never lies!)."""
    url = "/api/dari_blink_live/arm"
    name = "api:dari_blink_live:arm"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "error": "JSON invalide"}, status=400)
        entity_id = str(body.get("entity_id") or "").strip()
        want_arm = bool(body.get("arm"))
        coord, blink, sm = _find_blink_sync(hass, entity_id)
        if not sm or not coord:
            return web.json_response({"ok": False, "error": "Module Blink introuvable"}, status=404)

        net_id = getattr(sm, "network_id", None)
        # Temporarily pause ALL running hubs on this exact network_id so Blink releases its cloud command lock
        paused_warm: list[str] = []
        stopped_any = False
        for eid, hub in list(_HUBS.items()):
            cam, _ = _find_blink_camera(hass, eid)
            same_net = net_id is None or (cam is not None and getattr(cam, "network_id", None) == net_id)
            if same_net and (hub.is_running() or eid in _WARM_TARGETS):
                if eid in _WARM_TARGETS:
                    paused_warm.append(eid)
                    _WARM_TARGETS.discard(eid)
                if hub.is_running():
                    hub._stop_req.set()
                    stopped_any = True
        if stopped_any:
            await asyncio.sleep(2.4)

        last_err = ""
        confirmed = False
        try:
            for attempt in range(4):
                resp = await sm.async_arm(want_arm)
                code = resp.get("code") if isinstance(resp, dict) else None
                msg = str(resp.get("message", "")) if isinstance(resp, dict) else ""
                cmd_id = resp.get("id") if isinstance(resp, dict) else None
                if code == 307 or "busy" in msg.lower():
                    last_err = f"Blink occupé (307): {msg or 'System is busy'}"
                    await asyncio.sleep(2.5 + attempt * 1.8)
                    continue
                # Wait briefly for Blink cloud command completion if an id was returned
                if cmd_id:
                    for _ in range(6):
                        await asyncio.sleep(1.0)
                        with suppress(Exception):
                            cst = await blink_api.request_command_status(blink, net_id, cmd_id)
                            if isinstance(cst, dict) and cst.get("complete") is True:
                                break
                else:
                    await asyncio.sleep(1.2)
                with suppress(Exception):
                    await sm.get_network_info()
                if bool(getattr(sm, "arm", None)) == want_arm:
                    confirmed = True
                    break
                last_err = msg or "État Blink non confirmé après commande"
                await asyncio.sleep(2.0)

            with suppress(Exception):
                await coord.async_refresh()
            actual = bool(getattr(sm, "arm", False))
            if actual == want_arm:
                confirmed = True
        finally:
            for eid in paused_warm:
                _WARM_TARGETS.add(eid)
                _get_hub(hass, eid).ensure_warm()

        state_str = "armed_away" if bool(getattr(sm, "arm", False)) else "disarmed"
        if not confirmed:
            return web.json_response(
                {
                    "ok": False,
                    "armed": bool(getattr(sm, "arm", False)),
                    "state": state_str,
                    "error": last_err or "Blink Home1 occupé (307) — réessayez dans quelques secondes",
                },
                status=502,
            )
        return web.json_response({"ok": True, "armed": want_arm, "state": state_str})


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    hass.http.register_view(DariBlinkStatusView())
    hass.http.register_view(DariBlinkUsbClipView())
    hass.http.register_view(DariBlinkWarmView())
    hass.http.register_view(DariBlinkArmView())
    hass.http.register_view(DariBlinkFrameView())
    hass.http.register_view(DariBlinkClipView())
    hass.http.register_view(DariBlinkSnapView())
    hass.http.register_view(DariBlinkStreamView())

    def _run_patch(_event_or_now=None):
        _patch_blink_coordinators(hass)

    _patch_blink_coordinators(hass)
    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, _run_patch)
    async_track_time_interval(hass, _run_patch, timedelta(seconds=120))
    _LOGGER.info(
        "Dari Blink Live Hub v4.4 registered (Sync Module USB accent fix + %ss poll + USB cache clip + IDR live)",
        BLINK_POLL_INTERVAL_SEC,
    )
    return True
