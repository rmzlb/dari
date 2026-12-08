"""On-demand Blink IMMIS -> MPEG-TS / fragmented MP4 / MJPEG live stream relay for Dari.

Reuses Home Assistant's already-authenticated Blink coordinator in memory
(zero duplicate logins, zero token rotation conflicts, zero extra secrets).
Only connects to Blink's IMMIS server while an authenticated client is actively reading;
tears down the TLS socket, ffmpeg remuxer, and Blink liveview command immediately on disconnect.
"""
from __future__ import annotations

import asyncio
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

# Active per-camera stop events so re-opening immediately preempts a stale session
_ACTIVE_STOPS: dict[str, asyncio.Event] = {}
_CAM_LOCKS: dict[str, asyncio.Lock] = {}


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


async def _finish_blink_command(blink, network_id, command_id) -> None:
    """Politely terminate the Blink liveview cloud command in the background."""
    with suppress(Exception):
        await asyncio.wait_for(
            blink_api.request_command_done(blink, network_id, command_id),
            timeout=6,
        )


async def _stream_immi_ts(
    hass: HomeAssistant,
    cam,
    blink,
    on_ts_chunk,
    stop_event: asyncio.Event,
    max_sec: int,
) -> dict:
    """Connect to Blink IMMIS TLS server using readexactly() to prevent partial TLS drops."""
    resp = await blink_api.request_camera_liveview(
        blink, cam.network_id, cam.camera_id, camera_type=cam.camera_type
    )
    server_url = resp.get("server", "") if isinstance(resp, dict) else ""
    command_id = resp.get("command_id") if isinstance(resp, dict) else None
    polling_interval = max(2, int(resp.get("polling_interval", 2) or 2)) if isinstance(resp, dict) else 2
    if not server_url.startswith("immis://"):
        msg = resp.get("message") if isinstance(resp, dict) else None
        raise RuntimeError(msg or f"Liveview Blink indisponible ({server_url or 'caméra hors ligne ou occupée'})")

    target = urllib.parse.urlparse(server_url)
    host = target.hostname
    port = target.port or 443
    _LOGGER.info("Blink IMMIS liveview starting for %s -> %s:%s (cmd=%s)", cam.name.strip(), host, port, command_id)

    ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ssl_ctx.check_hostname = False
    ssl_ctx.verify_mode = ssl.CERT_NONE

    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(host, port, ssl=ssl_ctx), timeout=14
    )
    writer.write(_build_immi_auth_header(getattr(cam, "serial", ""), target))
    await writer.drain()

    started = time.monotonic()
    stats = {"bytes": 0, "packets": 0}

    latency_pkt = bytes([
        0x12, 0x00, 0x00, 0x03, 0xE8, 0x00, 0x00, 0x00, 0x18,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])

    async def recv_loop():
        try:
            while not stop_event.is_set():
                if time.monotonic() - started > max_sec:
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
                    stats["bytes"] += len(payload)
                    stats["packets"] += 1
                    ok = await on_ts_chunk(payload)
                    if not ok:
                        break
        except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError, ssl.SSLError, asyncio.CancelledError):
            pass
        finally:
            stop_event.set()

    async def keepalive_loop():
        tick = 0
        seq = 0
        try:
            while not stop_event.is_set():
                if tick % 10 == 0:
                    seq += 1
                    writer.write(bytes([0x0A]) + seq.to_bytes(4, "big") + bytes(4))
                writer.write(latency_pkt)
                await writer.drain()
                tick += 1
                await asyncio.sleep(1)
        except Exception:
            stop_event.set()

    async def poll_loop():
        try:
            await asyncio.sleep(polling_interval)
            while not stop_event.is_set() and command_id:
                st = await blink_api.request_command_status(blink, cam.network_id, command_id)
                if not isinstance(st, dict):
                    break
                if st.get("complete") is True:
                    stop_event.set()
                    return
                for cmd in st.get("commands", []) or []:
                    if cmd.get("id") == command_id and cmd.get("state_condition") in ("done", "error", "failed"):
                        stop_event.set()
                        return
                await asyncio.sleep(polling_interval)
        except Exception:
            pass

    tasks = [
        asyncio.create_task(recv_loop()),
        asyncio.create_task(keepalive_loop()),
        asyncio.create_task(poll_loop()),
    ]
    try:
        await stop_event.wait()
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        with suppress(Exception):
            writer.close()
        if command_id:
            # Fire cleanup in detached HA task so request cancellation does not abort it
            hass.async_create_task(_finish_blink_command(blink, cam.network_id, command_id))
        _LOGGER.info(
            "Blink IMMIS liveview stopped for %s (%d B, %d pkts, %.1fs)",
            cam.name.strip(), stats["bytes"], stats["packets"], time.monotonic() - started,
        )
    return stats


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
        return web.json_response({"ok": True, "cameras": cams})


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

        try:
            max_sec = max(10, min(300, int(request.query.get("max_sec", "180"))))
        except ValueError:
            max_sec = 180

        # Preempt any previous lingering stream on the same camera cleanly
        prev_ev = _ACTIVE_STOPS.get(entity_id)
        if prev_ev is not None:
            prev_ev.set()

        lock = _CAM_LOCKS.setdefault(entity_id, asyncio.Lock())
        try:
            await asyncio.wait_for(lock.acquire(), timeout=5)
        except asyncio.TimeoutError:
            return web.json_response({"error": "Flux déjà en cours sur cette caméra"}, status=409)

        stop_ev = asyncio.Event()
        _ACTIVE_STOPS[entity_id] = stop_ev
        try:
            if fmt == "mp4":
                ctype = "video/mp4"
                ff_args = [
                    "-map", "0:v:0", "-map", "0:a:0?",
                    "-c:v", "copy",
                    "-c:a", "copy", "-bsf:a", "aac_adtstoasc",
                    "-max_interleave_delta", "500000",
                    "-f", "mp4",
                    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                    "pipe:1",
                ]
            elif fmt == "mjpeg":
                ctype = "multipart/x-mixed-replace; boundary=dari"
                ff_args = [
                    "-map", "0:v:0",
                    "-vf", "fps=10",
                    "-c:v", "mjpeg", "-q:v", "5",
                    "-f", "mpjpeg", "-boundary_tag", "dari",
                    "pipe:1",
                ]
            else:
                ctype = "video/mp2t"
                ff_args = []

            resp = web.StreamResponse(
                status=200,
                headers={
                    "Content-Type": ctype,
                    "Cache-Control": "no-store, no-cache, must-revalidate",
                    "X-Content-Type-Options": "nosniff",
                },
            )

            if fmt == "ts":
                prepared = False

                async def on_ts(chunk: bytes) -> bool:
                    nonlocal prepared
                    try:
                        if not prepared:
                            await resp.prepare(request)
                            prepared = True
                        await resp.write(chunk)
                        return True
                    except (ConnectionResetError, ConnectionError, asyncio.CancelledError):
                        return False

                try:
                    await _stream_immi_ts(hass, cam, blink, on_ts, stop_ev, max_sec)
                except Exception as err:
                    _LOGGER.warning("Blink live TS failed for %s: %s", entity_id, err)
                    if not prepared:
                        return web.json_response({"error": str(err)}, status=502)
                if prepared:
                    with suppress(Exception):
                        await resp.write_eof()
                return resp

            proc = await asyncio.create_subprocess_exec(
                "/usr/bin/ffmpeg",
                "-hide_banner", "-loglevel", "error",
                "-fflags", "+nobuffer+genpts+discardcorrupt",
                "-flags", "low_delay",
                "-analyzeduration", "5000000",
                "-probesize", "3000000",
                "-f", "mpegts", "-i", "pipe:0",
                *ff_args,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

            prepared = False

            async def pump_stdout():
                nonlocal prepared
                assert proc.stdout is not None
                try:
                    while not stop_ev.is_set():
                        chunk = await proc.stdout.read(16384)
                        if not chunk:
                            break
                        if not prepared:
                            await resp.prepare(request)
                            prepared = True
                        await resp.write(chunk)
                except (ConnectionResetError, ConnectionError, asyncio.CancelledError):
                    pass
                finally:
                    stop_ev.set()

            async def on_ts_to_ff(chunk: bytes) -> bool:
                if proc.stdin is None or proc.returncode is not None:
                    return False
                try:
                    proc.stdin.write(chunk)
                    await proc.stdin.drain()
                    return True
                except (BrokenPipeError, ConnectionResetError, asyncio.CancelledError):
                    return False

            pump_task = asyncio.create_task(pump_stdout())
            err_msg = None
            try:
                await _stream_immi_ts(hass, cam, blink, on_ts_to_ff, stop_ev, max_sec)
            except Exception as err:
                err_msg = str(err)
                _LOGGER.warning("Blink live %s failed for %s: %s", fmt, entity_id, err)
            finally:
                stop_ev.set()
                if proc.stdin:
                    with suppress(Exception):
                        proc.stdin.close()
                with suppress(Exception):
                    await asyncio.wait_for(pump_task, timeout=2)
                if not pump_task.done():
                    pump_task.cancel()
                if proc.returncode is None:
                    with suppress(Exception):
                        proc.kill()
                with suppress(Exception):
                    await proc.wait()

            if not prepared:
                return web.json_response({"error": err_msg or "Aucun flux vidéo reçu de Blink"}, status=502)
            with suppress(Exception):
                await resp.write_eof()
            return resp
        finally:
            if _ACTIVE_STOPS.get(entity_id) is stop_ev:
                _ACTIVE_STOPS.pop(entity_id, None)
            lock.release()


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    hass.http.register_view(DariBlinkStatusView())
    hass.http.register_view(DariBlinkStreamView())
    _LOGGER.info("Dari Blink Live Stream Relay registered (/api/dari_blink_live/{entity_id}.{mp4,ts,mjpeg})")
    return True
