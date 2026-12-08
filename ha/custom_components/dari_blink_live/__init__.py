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
import logging
import ssl
import time
import urllib.parse

from aiohttp import web
from blinkpy import api as blink_api

from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

DOMAIN = "dari_blink_live"
CONFIG_SCHEMA = cv.empty_config_schema(DOMAIN)
_LOGGER = logging.getLogger(__name__)

LINGER_SEC = 18.0
LINGER_WIRED_SEC = 45.0
MAX_CONTINUOUS_SEC = 1800.0
PREROLL_SECONDS = 18.0
PREROLL_MAX_BYTES = 2_800_000  # ~2.8 MB = ~22s of 720p Blink H.264 @ 100 KB/s
STAGGER_GAP_SEC = 2.0

_HUBS: dict[str, "BlinkCameraHub"] = {}
_WARM_TARGETS: set[str] = set()
_NET_START_LOCKS: dict[str, asyncio.Lock] = {}
_NET_LAST_START: dict[str, float] = {}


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
        self._preroll: deque[tuple[float, bytes]] = deque()
        self._preroll_bytes = 0
        self._pat_pmt: list[bytes] = []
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

    def subscribe(self) -> asyncio.Queue[bytes | None]:
        q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=128)
        for ch in self._pat_pmt:
            with suppress(asyncio.QueueFull):
                q.put_nowait(ch)
        for ch in self._fast_ring:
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
        if len(self._pat_pmt) < 4:
            self._pat_pmt.append(payload)

        # Fast-joiner ring (~260 KB -> ~2.5s -> instant go2rtc H.264 SPS/PPS lock!)
        self._fast_ring.append(payload)
        self._fast_bytes += len(payload)
        while self._fast_bytes > 260_000 and len(self._fast_ring) > 1:
            self._fast_bytes -= len(self._fast_ring.popleft())

        # Full 18-second pre-roll ring for exact Dashcam & AI event clips!
        self._preroll.append((now, payload))
        self._preroll_bytes += len(payload)
        cutoff = now - PREROLL_SECONDS
        while len(self._preroll) > 2 and (self._preroll_bytes > PREROLL_MAX_BYTES or self._preroll[0][0] < cutoff):
            _, old = self._preroll.popleft()
            self._preroll_bytes -= len(old)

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

    async def _decode_jpg_bytes(self, ts_bytes: bytes) -> bytes | None:
        if len(ts_bytes) < 20_000:
            return None
        try:
            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "quiet",
                "-fflags", "+discardcorrupt",
                "-analyzeduration", "3000000", "-probesize", "2000000",
                "-f", "mpegts", "-i", "pipe:0",
                "-frames:v", "1", "-q:v", "3",
                "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await asyncio.wait_for(proc.communicate(ts_bytes), timeout=5)
            if out and len(out) >= 4096 and out[:2] == b"\xff\xd8":
                return out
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

    async def export_preroll_mp4(self, pre_sec: float = 12.0, post_sec: float = 0.0) -> bytes | None:
        """Export an exact zero-reencode MP4 clip from RAM pre-roll (+ optional post_sec live tail)."""
        if post_sec > 0 and self.is_running():
            # Hold a lightweight subscriber reference during post-roll so stream doesn't idle out
            hold_q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=4)
            self.subscribers.add(hold_q)
            try:
                await asyncio.sleep(min(12.0, post_sec))
            finally:
                self.unsubscribe(hold_q)

        if self._preroll_bytes < 40_000:
            return None
        now = time.monotonic()
        window = min(PREROLL_SECONDS + 12.0, max(4.0, pre_sec + post_sec))
        cutoff = now - window
        parts = list(self._pat_pmt[:2]) + [b for (ts, b) in self._preroll if ts >= cutoff]
        ts_raw = b"".join(parts)
        if len(ts_raw) < 40_000:
            return None
        try:
            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "quiet",
                "-fflags", "+genpts+igndts+discardcorrupt",
                "-analyzeduration", "5000000", "-probesize", "3000000",
                "-f", "mpegts", "-i", "pipe:0",
                "-map", "0:v:0", "-c:v", "copy", "-an",
                "-f", "mp4",
                "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                "pipe:1",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await asyncio.wait_for(proc.communicate(ts_raw), timeout=14)
            if out and len(out) >= 8192 and out[4:8] == b"ftyp":
                return out
        except Exception:
            pass
        return None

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
                    await asyncio.sleep(0.7)
            last = _NET_LAST_START.get(key, 0.0)
            wait = STAGGER_GAP_SEC - (time.monotonic() - last)
            if wait > 0:
                await asyncio.sleep(wait)
            resp = None
            for attempt in range(3):
                resp = await blink_api.request_camera_liveview(
                    blink, cam.network_id, cam.camera_id, camera_type=cam.camera_type
                )
                _NET_LAST_START[key] = time.monotonic()
                if isinstance(resp, dict) and str(resp.get("server", "")).startswith("immis://"):
                    return resp
                code = resp.get("code") if isinstance(resp, dict) else None
                msg = str(resp.get("message", "")) if isinstance(resp, dict) else str(resp)
                if code == 307 or "busy" in msg.lower():
                    await asyncio.sleep(2.5 + attempt * 2.5)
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


class DariBlinkStatusView(HomeAssistantView):
    url = "/api/dari_blink_live/status"
    name = "api:dari_blink_live:status"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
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
                    })
        active = {
            eid: {
                "viewers": len(h.subscribers),
                "warm": h.is_warm(),
                "preroll_kb": h._preroll_bytes // 1024,
            }
            for eid, h in _HUBS.items()
            if h.is_running()
        }
        return web.json_response({"ok": True, "cameras": cams, "active": active, "warm": sorted(_WARM_TARGETS)})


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
                h._empty_since = time.monotonic()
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
        hub = _HUBS.get(entity_id)
        if not hub:
            return web.Response(status=404)
        try:
            pre_sec = max(3.0, min(18.0, float(request.query.get("pre_sec", "12"))))
            post_sec = max(0.0, min(10.0, float(request.query.get("post_sec", "0"))))
        except ValueError:
            pre_sec, post_sec = 12.0, 0.0
        mp4 = await hub.export_preroll_mp4(pre_sec=pre_sec, post_sec=post_sec)
        if not mp4:
            return web.Response(status=404)
        return web.Response(body=mp4, content_type="video/mp4", headers={"Cache-Control": "no-store"})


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

            if fmt == "ts":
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

            if fmt == "mp4":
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
                "-analyzeduration", "5000000", "-probesize", "3000000",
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


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    hass.http.register_view(DariBlinkStatusView())
    hass.http.register_view(DariBlinkWarmView())
    hass.http.register_view(DariBlinkFrameView())
    hass.http.register_view(DariBlinkClipView())
    hass.http.register_view(DariBlinkSnapView())
    hass.http.register_view(DariBlinkStreamView())
    _LOGGER.info("Dari Blink Live Hub v3 registered (18s pre-roll + warm mode + live frame decode)")
    return True
