"""Production multi-client Blink IMMIS live-stream hub for Dari & go2rtc.

Key features:
- Reuses Home Assistant's already-authenticated Blink coordinator in memory (zero extra 2FA/secrets).
- ONE shared IMMIS TLS producer per camera across unlimited concurrent consumers
  (prevents Chrome/Safari Range double-fetch & tab switching from tripping Blink 307 System is busy).
- Staggered per-network handshake lock so multiple cameras on the same Sync Module start cleanly.
- 12s linger grace period after the last viewer disconnects (0 ms resume on card <-> Studio switch).
- Seamless continuous auto-renew when Blink ends a cloud liveview window (holds stream open for go2rtc MSE!).
- Captures a fresh live JPEG frame cache while streaming so overview thumbnails are never stale.
- Clean teardown when idle (0% background traffic or battery drain once viewers leave).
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

LINGER_SEC = 12.0
MAX_CONTINUOUS_SEC = 1800.0  # 30 min safety cap per uninterrupted watch
STAGGER_GAP_SEC = 2.0        # Spacing between liveview starts on the same Blink Sync Module

_HUBS: dict[str, "BlinkCameraHub"] = {}
_NET_START_LOCKS: dict[str, asyncio.Lock] = {}
_NET_LAST_START: dict[str, float] = {}


def _find_blink_camera(hass: HomeAssistant, entity_id: str):
    """Resolve `camera.<slug>` to the live authenticated `blinkpy` BlinkCamera object."""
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
    """Build exact 122-byte Blink IMMIS binary authentication header."""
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
    """Close a Blink liveview command quietly without spamming blinkpy.auth logs on empty bodies."""
    if not command_id:
        return
    with suppress(Exception):
        url = f"{blink.urls.base_url}/network/{network_id}/command/{command_id}/done/"
        headers = blink.auth.header
        session = blink.auth.session
        if session is not None:
            async with session.post(url, headers=headers, timeout=5) as resp:
                await resp.read()


LATENCY_PKT = bytes([
    0x12, 0x00, 0x00, 0x03, 0xE8, 0x00, 0x00, 0x00, 0x18,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
])


class BlinkCameraHub:
    """Shared single IMMIS session per camera with linger grace period & seamless auto-renew."""

    def __init__(self, hass: HomeAssistant, entity_id: str) -> None:
        self.hass = hass
        self.entity_id = entity_id
        self.subscribers: set[asyncio.Queue[bytes | None]] = set()
        self._task: asyncio.Task | None = None
        self._stop_req = asyncio.Event()
        self._first_chunk = asyncio.Event()
        self._last_error: str | None = None
        self._empty_since: float | None = None
        self._session_started_at: float = 0.0
        # Small ring buffer of recent TS chunks (~380 KB) for fast late-joiners
        self._ring: deque[bytes] = deque()
        self._ring_bytes = 0
        self._pat_pmt: list[bytes] = []
        self.last_jpg: bytes | None = None
        self.last_jpg_ts: float = 0.0
        self._snap_busy = False

    def subscribe(self) -> asyncio.Queue[bytes | None]:
        q: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=96)
        # Pre-seed late joiners with PAT/PMT + recent TS chunks so ffmpeg/go2rtc locks instantly
        for ch in self._pat_pmt:
            with suppress(asyncio.QueueFull):
                q.put_nowait(ch)
        for ch in self._ring:
            with suppress(asyncio.QueueFull):
                q.put_nowait(ch)
        self.subscribers.add(q)
        self._empty_since = None
        self._ensure_running()
        return q

    def unsubscribe(self, q: asyncio.Queue[bytes | None]) -> None:
        self.subscribers.discard(q)
        if not self.subscribers:
            self._empty_since = time.monotonic()

    def _ensure_running(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stop_req.clear()
        self._first_chunk.clear()
        self._last_error = None
        self._ring.clear()
        self._ring_bytes = 0
        self._pat_pmt.clear()
        self._session_started_at = time.monotonic()
        self._task = self.hass.async_create_task(self._run_loop())

    def _broadcast(self, payload: bytes) -> None:
        # Remember first few chunks (PAT/PMT) for late-joining clients
        if len(self._pat_pmt) < 4:
            self._pat_pmt.append(payload)
        self._ring.append(payload)
        self._ring_bytes += len(payload)
        while self._ring_bytes > 380_000 and len(self._ring) > 1:
            old = self._ring.popleft()
            self._ring_bytes -= len(old)
        if not self._first_chunk.is_set():
            self._first_chunk.set()
        for q in list(self.subscribers):
            if q.full():
                with suppress(asyncio.QueueEmpty):
                    q.get_nowait()
            with suppress(asyncio.QueueFull):
                q.put_nowait(payload)
        # Refresh in-memory JPEG thumbnail every 45s while streaming (0 extra Blink traffic!)
        now = time.monotonic()
        if not self._snap_busy and self._ring_bytes >= 180_000 and (now - self.last_jpg_ts > 45.0):
            self._snap_busy = True
            sample = b"".join(self._pat_pmt[:2]) + b"".join(self._ring)
            self.hass.async_create_task(self._extract_live_jpg(sample))

    async def _extract_live_jpg(self, ts_bytes: bytes) -> None:
        try:
            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg", "-hide_banner", "-loglevel", "quiet",
                "-f", "mpegts", "-i", "pipe:0",
                "-frames:v", "1", "-q:v", "4", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            out, _ = await asyncio.wait_for(proc.communicate(ts_bytes), timeout=6)
            if out and len(out) >= 4096 and out[:2] == b"\xff\xd8":
                self.last_jpg = out
                self.last_jpg_ts = time.monotonic()
        except Exception:
            pass
        finally:
            self._snap_busy = False

    def _idle_expired(self) -> bool:
        return (
            not self.subscribers
            and self._empty_since is not None
            and (time.monotonic() - self._empty_since) >= LINGER_SEC
        )

    async def _request_liveview_staggered(self, cam, blink):
        # Blink Mini (owl / mini) connects direct over Wi-Fi; Outdoor/Doorbell share Sync Module RF
        is_mini = (getattr(cam, "camera_type", "") or "").lower() in ("mini", "owl")
        key = f"mini:{cam.camera_id}" if is_mini else f"net:{cam.network_id}"
        lock = _NET_START_LOCKS.setdefault(key, asyncio.Lock())
        async with lock:
            # Immediately release any idle lingering sibling hub on the same Sync Module so camera switches are instant!
            if not is_mini:
                freed = False
                for other_eid, other_hub in list(_HUBS.items()):
                    if other_eid != self.entity_id and not other_hub.subscribers and other_hub._task and not other_hub._task.done():
                        other_hub._stop_req.set()
                        freed = True
                if freed:
                    await asyncio.sleep(0.8)
            last = _NET_LAST_START.get(key, 0.0)
            wait = STAGGER_GAP_SEC - (time.monotonic() - last)
            if wait > 0:
                await asyncio.sleep(wait)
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
                    _LOGGER.info("Blink %s busy (307), retrying in %ds...", self.entity_id, 2 + attempt * 2)
                    await asyncio.sleep(2 + attempt * 2)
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
                if time.monotonic() - self._session_started_at > MAX_CONTINUOUS_SEC:
                    _LOGGER.info("Blink hub %s reached 30m cap, closing cleanly", self.entity_id)
                    break

                cam, blink = _find_blink_camera(self.hass, self.entity_id)
                if not cam or not blink:
                    self._last_error = "Caméra Blink introuvable"
                    break
                if getattr(cam, "online", True) is False:
                    self._last_error = "Caméra Blink hors ligne"
                    break

                try:
                    resp = await self._request_liveview_staggered(cam, blink)
                except Exception as err:
                    self._last_error = f"Erreur API Blink: {err}"
                    failures += 1
                    if failures >= 3 or not self.subscribers:
                        break
                    await asyncio.sleep(2.5)
                    continue

                server_url = resp.get("server", "") if isinstance(resp, dict) else ""
                command_id = resp.get("command_id") if isinstance(resp, dict) else None
                poll_iv = max(2, int(resp.get("polling_interval", 2) or 2)) if isinstance(resp, dict) else 2
                if not server_url.startswith("immis://"):
                    self._last_error = (resp.get("message") if isinstance(resp, dict) else None) or "Liveview Blink indisponible"
                    failures += 1
                    if failures >= 2 or not self.subscribers:
                        break
                    await asyncio.sleep(3.0)
                    continue

                got_bytes = await self._pump_single_immi(cam, blink, server_url, command_id, poll_iv)
                if got_bytes > 8192:
                    failures = 0
                else:
                    failures += 1
                    if failures >= 3:
                        self._last_error = "Aucun flux vidéo reçu de Blink"
                        break

                if self._stop_req.is_set() or self._idle_expired() or not self.subscribers:
                    break
                # Brief breath before seamlessly chaining the next IMMIS liveview window!
                _LOGGER.info("Blink hub %s chaining next live window (%d viewer(s))...", self.entity_id, len(self.subscribers))
                await asyncio.sleep(1.0)
        finally:
            self._first_chunk.set()
            for q in list(self.subscribers):
                with suppress(asyncio.QueueFull):
                    q.put_nowait(None)
            _LOGGER.info("Blink hub %s stopped cleanly", self.entity_id)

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
                await asyncio.sleep(max(3, poll_iv))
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
                    await asyncio.sleep(max(3, poll_iv))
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
                    })
        active = {eid: len(h.subscribers) for eid, h in _HUBS.items() if h._task and not h._task.done()}
        return web.json_response({"ok": True, "cameras": cams, "active": active})


class DariBlinkSnapView(HomeAssistantView):
    url = r"/api/dari_blink_live/{entity_id}.jpg"
    name = "api:dari_blink_live:snap"
    requires_auth = True

    async def get(self, request: web.Request, entity_id: str) -> web.Response:
        hub = _HUBS.get(entity_id)
        if hub and hub.last_jpg:
            return web.Response(
                body=hub.last_jpg,
                content_type="image/jpeg",
                headers={"Cache-Control": "no-store"},
            )
        return web.Response(status=404)


class DariBlinkStreamView(HomeAssistantView):
    url = r"/api/dari_blink_live/{entity_id}.{fmt:(mp4|ts|mjpeg)}"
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
            # Wait briefly for first TS chunk so offline/error cameras return clean 502 instead of empty 200
            if q.empty() and not hub._first_chunk.is_set():
                with suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(hub._first_chunk.wait(), timeout=20)
                if q.empty() and hub._last_error:
                    return web.json_response({"error": hub._last_error}, status=502)

            if fmt == "ts":
                resp = web.StreamResponse(
                    status=200,
                    headers={
                        "Content-Type": "video/mp2t",
                        "Cache-Control": "no-store, no-cache, must-revalidate",
                    },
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
                    "-map", "0:v:0",
                    "-c:v", "copy",
                    "-an",
                    "-f", "mp4",
                    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                    "pipe:1",
                ]
            else:
                ctype = "multipart/x-mixed-replace; boundary=dari"
                ff_args = [
                    "-map", "0:v:0",
                    "-vf", "fps=10",
                    "-c:v", "mjpeg", "-q:v", "5",
                    "-f", "mpjpeg", "-boundary_tag", "dari",
                    "pipe:1",
                ]

            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg",
                "-hide_banner", "-loglevel", "error",
                "-fflags", "+nobuffer+genpts+igndts+discardcorrupt",
                "-flags", "low_delay",
                "-analyzeduration", "5000000",
                "-probesize", "3000000",
                "-f", "mpegts", "-i", "pipe:0",
                *ff_args,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )

            resp = web.StreamResponse(
                status=200,
                headers={
                    "Content-Type": ctype,
                    "Cache-Control": "no-store, no-cache, must-revalidate",
                },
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
    hass.http.register_view(DariBlinkSnapView())
    hass.http.register_view(DariBlinkStreamView())
    _LOGGER.info("Dari Blink Live Hub registered (/api/dari_blink_live/{entity_id}.{ts,mp4,mjpeg,jpg})")
    return True
