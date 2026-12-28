#!/usr/bin/env python3
"""
Python-based macOS Host for Web Remote Desktop
Captures screen using MSS and streams via aiortc (WebRTC)
"""

import asyncio
import uuid
from collections import deque
from input_timing import relay_ack_duration_ms
import contextvars
import hashlib
import json
import socketio
import requests
import sys
import threading
import time
import re
import subprocess
import io
import math
import os
import inspect
import resource
from functools import wraps
from mss import mss as MSS
import numpy as np
import av
from PIL import Image
try:
    import cv2
    HAS_CV2 = True
except ImportError:
    cv2 = None
    HAS_CV2 = False
from aiortc import RTCPeerConnection, RTCSessionDescription, VideoStreamTrack, RTCConfiguration, RTCIceServer
from aiortc.mediastreams import MediaStreamError
import logging
from concurrent.futures import ThreadPoolExecutor
import screeninfo
from input_handler import InputHandler
from h264_videotoolbox_encoder import (
    H264VideoToolboxEncoder,
    warmup_videotoolbox,
)
from h264_encoder_policy import (
    H264SessionPolicyProvider,
    MediaSessionIntent,
    PolicySelection,
    policy_version_from_environment,
    resolve_h264_policy,
    select_measured_media_policy,
)
from media_apply_coordinator import MediaApplyCoordinator, MediaApplyIdentity
from dc_diagnostic_admission import DiagnosticAdmission
from media_timing import RtpFrameClock
from media_stage_metrics import FrameKey, FrameTraceRegistry, SenderFrameTraceContext, StageMetrics
from rtp_frame_observer import RtpFrameObserver, install_aiortc_observer
from input_frame_causality import InputFrameCausality
from observability import (
    configure_host_logging,
    emit_host_event,
    input_event_correlation,
    summarize_high_frequency_input_event,
    summarize_input_event,
)
from aiortc_media_sender import AiortcMediaSender
from adapters import CaptureAdapter, InputAdapter, LifecycleCoordinator, MediaSenderAdapter
from capture_experiment import CaptureExperiment
from screen_capture_backend import create_capture_backend
from capture_cadence import CaptureCadenceObserver, unavailable_capture_cadence
from capture_resource_owner import CaptureResourceOwner
from peer_cleanup_observation import PeerCleanupObservation, SEQUENCE_CAP, peer_cleanup_json
from input_admission_queue import InputAdmissionQueue, completed_future, AdmissionResult, input_queued_ns
# Production relay uses the bounded capture/encode pipeline.  The public symbol
# remains a fixture seam: tests can replace ``host.RelayFrameWorker`` with the
# old one-stage fake without changing the production default.
from relay_frame_worker import RelayCaptureEncodeWorker
RelayFrameWorker = RelayCaptureEncodeWorker
from runtime_observability import (
    RuntimeObservability, ResourceSampler, snapshot_relay_queue,
    CaptureObservation, unavailable_capture_observation,
)

if __name__ == "__main__":
    host_log_handler = configure_host_logging()
else:
    logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


async def _noop_async():
    return None

RESET_ACK_MIRROR_MAX_BUFFER_BYTES = 32 * 1024
RESET_ACK_MIRROR_MAX_PACKET_BYTES = 4 * 1024

# Diagnostic rows share the input DataChannel, so shed only those rows when
# the Host is demonstrably under scheduler/capture pressure.  These thresholds
# are intentionally conservative: they protect control traffic without
# changing the media profile, capture dimensions, or frame cadence.
DIAGNOSTIC_PRESSURE_SCHEDULER_RATIO = 3.0
DIAGNOSTIC_PRESSURE_LOOP_LAG_MS = 100.0
DIAGNOSTIC_PRESSURE_CAPTURE_AGE_MS = 500.0
DIAGNOSTIC_PRESSURE_CAPTURE_DURATION_MS = 500.0
DIAGNOSTIC_PRESSURE_CAPTURE_INTERVAL_MS = 500.0

V2_INPUT_ACK_STATUSES = frozenset({
    "applied",
    "duplicate",
    "stale-lease",
    "sequence-gap",
    "resync-required",
    "invalid-input",
    "unsupported-code",
    "execution-failed",
})

# aiortc's encoder factory has no sender parameter. Its sender coroutine
# supplies the immutable policy snapshot for just that PeerConnection.
_sender_h264_policy = contextvars.ContextVar("wrd_sender_h264_policy", default=None)
_sender_frame_trace_context = contextvars.ContextVar("wrd_sender_frame_trace_context", default=None)


def detailed_frame_trace_enabled(environ=None):
    """Detailed per-frame evidence is opt-in; normal Hosts keep counter-only media."""
    source = os.environ if environ is None else environ
    return source.get("WRD_FRAME_TRACE_DETAIL") == "1"

# Monkey-patch aiortc to use VideoToolbox hardware encoder for H.264
try:
    import aiortc.codecs as _aiortc_codecs
    import aiortc.rtcrtpsender as _aiortc_rtcrtpsender
    _original_get_encoder = _aiortc_codecs.get_encoder
    _original_next_encoded_frame = _aiortc_rtcrtpsender.RTCRtpSender._next_encoded_frame

    @wraps(_original_next_encoded_frame)
    async def _patched_next_encoded_frame(sender, codec):
        token = _sender_h264_policy.set(getattr(sender, "_wrd_h264_policy", None))
        trace_token = _sender_frame_trace_context.set(getattr(sender, "_wrd_frame_trace_context", None))
        try:
            return await _original_next_encoded_frame(sender, codec)
        finally:
            _sender_h264_policy.reset(token)
            _sender_frame_trace_context.reset(trace_token)

    def _patched_get_encoder(codec):
        if codec.mimeType.lower() == "video/h264":
            policy = _sender_h264_policy.get()
            if policy is not None:
                logger.info("Using session-bound custom H.264 encoder for negotiated codec: %s", codec)
                return H264VideoToolboxEncoder(
                    policy=policy,
                    frame_trace_context=_sender_frame_trace_context.get(),
                )
            # Never source a policy from process-global state for an arbitrary
            # aiortc sender outside this Host session.
            return _original_get_encoder(codec)
        logger.info("Using aiortc default encoder for negotiated codec: %s", codec)
        return _original_get_encoder(codec)

    _aiortc_codecs.get_encoder = _patched_get_encoder
    _aiortc_rtcrtpsender.get_encoder = _patched_get_encoder
    _aiortc_rtcrtpsender.RTCRtpSender._next_encoded_frame = _patched_next_encoded_frame

    # Basic input correlation is sparse and ABI checked; detailed stages stay opt-in.
    _rtp_frame_observer = RtpFrameObserver()
    _rtp_observer_ready, _rtp_observer_reason = install_aiortc_observer(_rtp_frame_observer)
    if not _rtp_observer_ready:
        logger.warning("RTP frame observer unavailable: %s", _rtp_observer_reason)

    # Reorder video codecs so H.264 is preferred over VP8 in SDP negotiation
    video_codecs = _aiortc_codecs.CODECS["video"]
    h264_codecs = [c for c in video_codecs if c.mimeType == "video/H264"]
    h264_rtx = [c for c in video_codecs if c.mimeType == "video/rtx" and c.parameters.get("apt") in {c.payloadType for c in h264_codecs}]
    vp8_codecs = [c for c in video_codecs if c.mimeType == "video/VP8"]
    vp8_rtx = [c for c in video_codecs if c.mimeType == "video/rtx" and c not in h264_rtx]
    video_codecs[:] = h264_codecs + h264_rtx + vp8_codecs + vp8_rtx

    logger.info("Patched aiortc H.264 encoder to use VideoToolbox and reordered codecs")
except Exception as e:
    logger.warning(f"Failed to patch VideoToolbox encoder: {e}")

# Monkey-patch aioice consent timeout: increase tolerance for system load spikes.
# Default CONSENT_FAILURES=6 × CONSENT_INTERVAL=5s = 30s timeout.
# Under load the event loop may not process STUN responses in time.
# Increase to 12 failures × ~4s interval = ~48s effective timeout.
try:
    import aioice.ice as _aioice_ice
    _aioice_ice.CONSENT_FAILURES = 12
    _aioice_ice.CONSENT_INTERVAL = 4
    logger.info("Patched aioice consent: failures=%d interval=%ds (effective timeout ~%ds)",
                _aioice_ice.CONSENT_FAILURES, _aioice_ice.CONSENT_INTERVAL,
                _aioice_ice.CONSENT_FAILURES * _aioice_ice.CONSENT_INTERVAL)
except Exception as e:
    logger.warning(f"Failed to patch aioice consent timeout: {e}")

# Monkey-patch aioice Transaction.__retry: when the underlying UDP transport
# is closed (e.g. PC teardown), retry timers fire on a dead socket and spam
# the logs with uncaught exceptions. Cancel the timer and fail the future
# gracefully instead of leaving orphaned retry callbacks.
try:
    import aioice.stun as _aioice_stun
    _original_tx_retry = _aioice_stun.Transaction._Transaction__retry

    def _patched_tx_retry(self):
        try:
            _original_tx_retry(self)
        except Exception as exc:
            handle = getattr(self, '_Transaction__timeout_handle', None)
            if handle:
                handle.cancel()
            future = getattr(self, '_Transaction__future', None)
            if future and not future.done():
                future.set_exception(exc)

    _aioice_stun.Transaction._Transaction__retry = _patched_tx_retry
    logger.info("Patched aioice Transaction.__retry to handle closed transports gracefully")
except Exception as e:
    logger.warning(f"Failed to patch aioice Transaction.__retry: {e}")

# Monkey-patch aioice Connection / TurnTransport teardown to prevent 50Hz spin
# loops on trickle-ICE close and leaked TURN waiter tasks.
try:
    from aioice_cleanup_patch import install_aioice_cleanup_patches
    _aioice_cleanup_status = install_aioice_cleanup_patches()
    logger.info("Patched aioice cleanup lifecycle: %s", _aioice_cleanup_status)
except Exception as e:
    logger.warning(f"Failed to patch aioice cleanup lifecycle: {e}")

# Configuration
SERVER_URL = os.environ.get('SERVER_URL', "http://127.0.0.1:8080")
HOST_SHARED_SECRET = os.environ.get('HOST_SHARED_SECRET') or os.environ.get('HOST_PASSWORD', '')

MEDIA_PROFILE_DEFAULT = {
    "profile": "high",
    "width": 1280,
    "height": 720,
    "target_fps": 20,
    "video_bitrate_kbps": 2500,
}


LOCK_AUTO_SHRINK_SIZES = {(640, 360), (854, 480)}
PRESENTATION_RUNGS = {(960, 540), (1280, 720), (1600, 900), (1920, 1080)}

TUNNEL_RELAY_PROFILE_ORDER = ["high", "medium", "low", "survival"]
TUNNEL_RELAY_PROFILES = {
    "high": {
        "name": "high",
        "width": 1280,
        "height": 720,
        "fps": 8,
        "jpeg_quality": 30,
        "max_in_flight_frames": 2,
    },
    "medium": {
        "name": "medium",
        "width": 960,
        "height": 540,
        "fps": 6,
        "jpeg_quality": 26,
        "max_in_flight_frames": 2,
    },
    "low": {
        "name": "low",
        "width": 854,
        "height": 480,
        "fps": 4,
        "jpeg_quality": 22,
        "max_in_flight_frames": 1,
    },
    "survival": {
        "name": "survival",
        "width": 640,
        "height": 360,
        "fps": 2,
        "jpeg_quality": 18,
        "max_in_flight_frames": 1,
    },
}


def should_verify_tls(server_url: str) -> bool:
    from urllib.parse import urlparse

    if os.environ.get("WRD_INSECURE_SKIP_TLS_VERIFY") != "1":
        return True
    host = urlparse(server_url).hostname or ""
    return host not in {"127.0.0.1", "localhost"}


def split_env_list(value):
    return [item.strip() for item in str(value or "").split(",") if item.strip()]


def is_strict_stun_policy():
    media_policy = (os.environ.get("WRD_MEDIA_POLICY") or os.environ.get("MEDIA_POLICY") or "").strip().lower()
    if not media_policy:
        return True
    return media_policy == "strict-stun"


def normalize_network_mode(mode):
    value = str(mode or "").strip().lower()
    if value in {"lan", "auto", "stun", "relay", "tunnel"}:
        return value
    return ""


def should_include_turn_for_mode(mode):
    """Session-scoped TURN: always on for relay; optional for auto; never for lan/stun/tunnel."""
    normalized = normalize_network_mode(mode)
    if normalized == "relay":
        return True
    if normalized in {"lan", "stun", "tunnel"}:
        return False
    # auto / unknown: include TURN only when not under strict-stun default policy
    return not is_strict_stun_policy()


def normalize_turn_url(url):
    """Match signal-server normalizeTurnUrl so env/json fingerprints agree."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    match = re.match(r"^(turns?):([^?]+)(?:\?(.*))?$", raw, flags=re.IGNORECASE)
    if not match:
        return raw
    scheme = match.group(1).lower()
    host_port = match.group(2).strip()
    query = match.group(3) or ""
    transport = "udp"
    for part in query.split("&"):
        if not part:
            continue
        key, _, value = part.partition("=")
        if key.strip().lower() == "transport" and value.strip():
            candidate = value.strip().lower()
            transport = candidate if candidate in {"udp", "tcp"} else "udp"
            break
    return f"{scheme}:{host_port}?transport={transport}"


def normalize_turn_urls(value):
    if isinstance(value, (list, tuple)):
        items = [str(item).strip() for item in value if str(item or "").strip()]
    else:
        items = split_env_list(value)
    normalized = []
    for item in items:
        url = normalize_turn_url(item)
        if url and url not in normalized:
            normalized.append(url)
    return normalized


def get_turn_fingerprint(turn_urls=None, username=None):
    try:
        from turn_catalog import get_turn_fingerprint as catalog_fingerprint
        from turn_catalog import get_cached_turn_catalog, resolve_turn_server
    except ImportError:
        catalog_fingerprint = None
        get_cached_turn_catalog = None
        resolve_turn_server = None

    if catalog_fingerprint is not None and turn_urls is None and username is None:
        catalog = get_cached_turn_catalog()
        selected = resolve_turn_server(catalog, catalog.get("defaultId"))
        if selected:
            return catalog_fingerprint(selected.get("urls"), selected.get("username"))
    if catalog_fingerprint is not None:
        return catalog_fingerprint(turn_urls, username)

    raw_urls = turn_urls if turn_urls is not None else os.environ.get("TURN_URLS")
    urls = sorted(normalize_turn_urls(raw_urls))
    user = str(username if username is not None else os.environ.get("TURN_USERNAME") or "").strip()
    if not urls:
        return ""
    material = f"{','.join(urls)}|{user}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def get_host_turn_capability(selected_turn_server_id=None, turn_override=None):
    if isinstance(turn_override, dict):
        urls = normalize_turn_urls(turn_override.get("urls") or [])
        username = str(turn_override.get("username") or "").strip()
        credential = str(turn_override.get("credential") or "").strip()
        selected_id = str(turn_override.get("selectedTurnServerId") or "").strip()
        fingerprint = str(turn_override.get("turnFingerprint") or "").strip()
        return {
            "turnReady": bool(urls and username and credential and selected_id and fingerprint),
            "turnFingerprint": fingerprint,
            "supportsSessionTurn": True,
            "supportsMultiTurn": False,
            "turnServerId": selected_id,
            "defaultTurnServerId": selected_id,
            "turnServerIds": [selected_id] if selected_id else [],
            **({"labTurnAppliedDigest": str(turn_override["appliedDigest"])} if turn_override.get("appliedDigest") else {}),
        }
    try:
        from turn_catalog import get_cached_turn_catalog, resolve_turn_server
    except ImportError:
        turn_urls = normalize_turn_urls(os.environ.get("TURN_URLS"))
        turn_username = str(os.environ.get("TURN_USERNAME") or "").strip()
        turn_credential = str(os.environ.get("TURN_CREDENTIAL") or "").strip()
        turn_ready = bool(turn_urls and turn_username and turn_credential)
        return {
            "turnReady": turn_ready,
            "turnFingerprint": get_turn_fingerprint(turn_urls, turn_username) if turn_ready else "",
            "supportsSessionTurn": True,
            "supportsMultiTurn": False,
            "turnServerId": "",
            "defaultTurnServerId": "",
            "turnServerIds": [],
        }

    catalog = get_cached_turn_catalog()
    servers = list(catalog.get("servers") or [])
    default_id = str(catalog.get("defaultId") or "")
    selected = resolve_turn_server(catalog, selected_turn_server_id or default_id)
    configured_servers = [server for server in servers if server.get("configured")]
    turn_ready = bool(selected and selected.get("configured")) or bool(configured_servers)
    selected_id = str((selected or {}).get("id") or default_id or "")
    fingerprint = ""
    if selected and selected.get("configured"):
        fingerprint = str(selected.get("fingerprint") or "")
    elif configured_servers:
        fingerprint = str(configured_servers[0].get("fingerprint") or "")
    return {
        "turnReady": turn_ready,
        "turnFingerprint": fingerprint,
        "supportsSessionTurn": True,
        "supportsMultiTurn": len(servers) >= 1,
        "turnServerId": selected_id,
        "defaultTurnServerId": default_id,
        "turnServerIds": [str(server.get("id") or "") for server in servers if server.get("id")],
    }


def format_diag_value(value):
    if isinstance(value, (dict, list, tuple)):
        try:
            return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        except Exception:
            return str(value)
    return str(value) if value is not None else "-"


def clamp_int(value, minimum, maximum, fallback):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return fallback
    return max(minimum, min(maximum, parsed))


def is_lock_rejected_size(width, height) -> bool:
    return (int(width), int(height)) in LOCK_AUTO_SHRINK_SIZES


def build_ice_servers(mode="auto", turn_server_id=None, turn_override=None):
    """Build Host ICE config; TURN inclusion is session/mode/id scoped."""
    ice_servers = []
    normalized_mode = normalize_network_mode(mode) or "auto"
    stun_urls = split_env_list(
        os.environ.get("STUN_URLS", "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302")
    )
    # relay mode: TURN only — avoid host/srflx distraction (no iceTransportPolicy in aiortc).
    if stun_urls and normalized_mode != "relay":
        ice_servers.append(RTCIceServer(urls=stun_urls))

    turn_urls = []
    turn_username = ""
    turn_credential = ""
    selected_id = ""
    if isinstance(turn_override, dict):
        turn_urls = normalize_turn_urls(turn_override.get("urls") or [])
        turn_username = str(turn_override.get("username") or "").strip()
        turn_credential = str(turn_override.get("credential") or "").strip()
        selected_id = str(turn_override.get("selectedTurnServerId") or "").strip()
    else:
      try:
        from turn_catalog import get_cached_turn_catalog, resolve_turn_server
        catalog = get_cached_turn_catalog()
        selected = resolve_turn_server(catalog, turn_server_id)
        if selected:
            turn_urls = normalize_turn_urls(selected.get("urls") or [])
            turn_username = str(selected.get("username") or "").strip()
            turn_credential = str(selected.get("credential") or "").strip()
            selected_id = str(selected.get("id") or "")
      except ImportError:
        turn_urls = normalize_turn_urls(os.environ.get("TURN_URLS"))
        turn_username = str(os.environ.get("TURN_USERNAME") or "").strip()
        turn_credential = str(os.environ.get("TURN_CREDENTIAL") or "").strip()

    include_turn = should_include_turn_for_mode(mode)

    if turn_urls and not include_turn:
        logger.info(
            "WRD_POLICY_INFO turn_omitted_for_mode mode=%s turn_server_id=%s turn_urls=%s",
            normalized_mode,
            selected_id or turn_server_id or "-",
            ",".join(turn_urls),
        )
    elif turn_urls and turn_username and turn_credential and include_turn:
        ice_servers.append(
            RTCIceServer(
                urls=turn_urls,
                username=turn_username,
                credential=turn_credential,
            )
        )
        logger.info(
            "TURN relay configured for Host ICE: mode=%s turn_server_id=%s urls=%s fingerprint=%s",
            normalized_mode,
            selected_id or turn_server_id or "-",
            ",".join(turn_urls),
            get_turn_fingerprint(turn_urls, turn_username)[:12],
        )
    elif turn_urls and include_turn:
        logger.warning(
            "TURN urls present for turn_server_id=%s but username/credential missing; TURN disabled",
            selected_id or turn_server_id or "-",
        )

    return ice_servers


def _monitor_value(monitor, key):
    if isinstance(monitor, dict):
        return monitor.get(key)
    return getattr(monitor, key, None)


def normalize_monitor_region(monitor):
    width = int(_monitor_value(monitor, "width") or 0)
    height = int(_monitor_value(monitor, "height") or 0)
    if width <= 0 or height <= 0:
        return None
    return {
        "left": int(_monitor_value(monitor, "left") if _monitor_value(monitor, "left") is not None else _monitor_value(monitor, "x") or 0),
        "top": int(_monitor_value(monitor, "top") if _monitor_value(monitor, "top") is not None else _monitor_value(monitor, "y") or 0),
        "width": width,
        "height": height,
    }


def is_valid_monitor_region(monitor):
    return normalize_monitor_region(monitor) is not None


def select_capture_monitor(monitors, fallback_monitors=None):
    if not monitors:
        raise RuntimeError("No monitors reported by MSS")

    candidates = list(monitors[1:] if len(monitors) > 1 else monitors)
    for monitor in candidates:
        normalized = normalize_monitor_region(monitor)
        if normalized:
            return normalized

    for monitor in monitors:
        normalized = normalize_monitor_region(monitor)
        if normalized:
            return normalized

    for monitor in fallback_monitors or []:
        normalized = normalize_monitor_region(monitor)
        if normalized:
            logger.warning("MSS reported only zero-sized monitors; using screeninfo fallback: %s", normalized)
            return normalized

    raise RuntimeError(f"No usable monitor reported by MSS: {monitors!r}")


def get_screeninfo_monitors():
    try:
        return screeninfo.get_monitors()
    except Exception as exc:
        logger.warning("Failed to read screeninfo monitors for fallback: %s", exc)
        return []


class OverlayNotifier:
    def __init__(self):
        self.proc = None
        self._lock = threading.Lock()
        self._start()

    def _start(self):
        if os.environ.get("WRD_DISABLE_OVERLAY") == "1":
            return
        try:
            script = os.path.join(os.path.dirname(__file__), "overlay_window.py")
            self.proc = subprocess.Popen(
                [sys.executable, script],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=open("/tmp/wrd-overlay.log", "a", encoding="utf-8"),
                text=True,
                bufsize=1,
            )
            logger.info("Started host overlay window")
        except Exception as e:
            logger.warning(f"Failed to start host overlay window: {e}")
            self.proc = None

    def send(self, event):
        if not self.proc or not self.proc.stdin or self.proc.poll() is not None:
            return
        try:
            with self._lock:
                self.proc.stdin.write(json.dumps(event, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
        except Exception as e:
            logger.debug(f"Failed to send overlay event: {e}")

    def stop(self):
        if not self.proc:
            return
        try:
            self.proc.terminate()
        except Exception:
            pass


class RelayOutputBuffer(io.BytesIO):
    def write(self, data):
        if self.tell() + len(data) > 16 * 1024 * 1024:
            raise ValueError('relay output exceeds buffer budget')
        return super().write(data)


class RelayJpegProcessor:
    """Split MSS capture from JPEG encoding for the bounded relay pipeline.

    ``capture`` creates a detached PIL image while the MSS screenshot is still
    owned by the capture worker.  ``encode`` owns that image until the JPEG is
    complete; the hand-off therefore never exposes an MSS object to the encoder
    thread.  ``__call__`` remains as a compatibility path for one-stage callers.
    """
    def __init__(self):
        self.sct = None
        self.monitor = None

    def _ensure_source(self):
        if self.sct is None:
            self.sct = MSS()
            self.monitor = select_capture_monitor(self.sct.monitors, fallback_monitors=get_screeninfo_monitors())

    def capture(self, request):
        self._ensure_source()
        width, height = self.monitor['width'], self.monitor['height']
        if width > 8192 or height > 8192 or width * height * 4 > 256 * 1024 * 1024:
            raise ValueError('relay source exceeds buffer budget')
        if request['width'] * request['height'] * 3 > 64 * 1024 * 1024:
            raise ValueError('relay target exceeds buffer budget')
        started = time.monotonic()
        shot = self.sct.grab(self.monitor)
        # asarray is a view of MSS BGRA, avoiding a second full BGRA allocation.
        img = np.asarray(shot)
        h, w = img.shape[:2]
        factor = 1
        for f in (2, 3, 4):
            if w // f <= request['width'] and h // f <= request['height']:
                factor = f
                break
        if factor > 1:
            img = img[::factor, ::factor]
        if img.shape[0] * img.shape[1] * 3 > 64 * 1024 * 1024:
            raise ValueError('relay image exceeds target buffer budget')
        image = Image.fromarray(img[:, :, 2::-1])
        return {'image': image, 'width': image.width, 'height': image.height,
                'captureMs': (time.monotonic() - started) * 1000}

    def encode(self, captured, request):
        image = captured.get('image') if isinstance(captured, dict) else None
        if image is None:
            raise ValueError('relay capture package is missing image')
        started = time.monotonic()
        buffer = RelayOutputBuffer()
        image.save(buffer, format='JPEG', quality=request['quality'], optimize=False, subsampling=2)
        if buffer.tell() > 16 * 1024 * 1024:
            raise ValueError('relay output exceeds buffer budget')
        return {'data': buffer.getvalue(), 'width': image.width, 'height': image.height,
                'encodeMs': (time.monotonic() - started) * 1000,
                'captureMs': captured.get('captureMs')}

    def release(self, captured):
        image = captured.get('image') if isinstance(captured, dict) else None
        close = getattr(image, 'close', None)
        if callable(close):
            close()

    def __call__(self, request):
        captured = self.capture(request)
        try:
            return self.encode(captured, request)
        finally:
            self.release(captured)

    def close(self):
        if self.sct is not None:
            self.sct.close()
            self.sct = None


RELAY_FRAME_SLOT_TTL_MS = 2000
RELAY_SAFE_INTEGER = 9007199254740991


def valid_relay_nonce(value, limit):
    return isinstance(value, str) and 0 < len(value) <= limit and all(32 <= ord(c) <= 126 for c in value)


def valid_relay_integer(value, minimum=0):
    return type(value) is int and minimum <= value <= RELAY_SAFE_INTEGER


def valid_relay_scope(scope):
    return (isinstance(scope, dict)
            and set(scope) == {'producerId', 'productionGeneration', 'connectionAttemptId', 'mediaGeneration', 'leaseEpoch'}
            and valid_relay_nonce(scope.get('producerId'), 64)
            and valid_relay_nonce(scope.get('connectionAttemptId'), 128)
            and valid_relay_integer(scope.get('productionGeneration'), 1)
            and valid_relay_integer(scope.get('mediaGeneration'))
            and valid_relay_integer(scope.get('leaseEpoch'), 1))


class TunnelRelayStreamer:
    """Low-FPS JPEG stream over Socket.IO/Cloudflare for networks where WebRTC ICE fails."""
    _retiring_worker = None
    # Keep the expiry contract available when the class is exercised in
    # isolation by the timing tests; the module constant remains the shared
    # production default for non-class helpers.
    _frame_slot_ttl_ms = 2000
    _safe_integer_max = 9007199254740991

    def __init__(self, sio):
        self.sio = sio
        self.task = None
        self._jpeg_worker = None
        self.viewer_id = None
        self.enabled = False
        self.suspended = False
        self.production_generation = 0
        self._lifecycle_generation = 0
        self.width = 960
        self.height = 540
        self.fps = 8
        self.profile_name = "medium"
        self.jpeg_quality = 26
        self.frame_id = 0
        self.producer_id = None
        self._relay_binding = None
        self._authority_is_current = None
        self._reset_relay_observation()
        self.ack_event = asyncio.Event()
        self.last_acked_frame_id = 0
        self.inflight_frames = {}
        self.stats_started_at = time.monotonic()
        self.stats_frames = 0
        self.stats_acked = 0
        self.stats_bytes = 0
        self.stats_encode_ms = 0.0
        self.stats_ack_latency_ms = 0.0
        self.stats_ack_samples = 0
        self.stats_timeout_count = 0
        self.good_ack_streak = 0
        self.backpressure_timeout_streak = 0
        self.last_ack_latency_ms = None
        self._transport_admission_waits_ms = deque(maxlen=120)
        self._transport_admission_wait_ms = None
        self._transport_admission_timeout_count = 0
        self.capture_slow_streak = 0
        self.capture_fast_streak = 0
        self.max_in_flight_frames = 2
        self._apply_profile("medium", reason="init", log=False)
        self._capture_profile_floor_index = self._profile_index(self.profile_name)

    @property
    def running(self):
        return bool(self.enabled and self.task is not None and not self.suspended)

    def _profile_spec(self, profile_name):
        return TUNNEL_RELAY_PROFILES.get(profile_name) or TUNNEL_RELAY_PROFILES["medium"]

    def _profile_index(self, profile_name):
        try:
            return TUNNEL_RELAY_PROFILE_ORDER.index(profile_name)
        except ValueError:
            return TUNNEL_RELAY_PROFILE_ORDER.index("medium")

    def _pick_initial_profile(self, width, height, fps):
        """Pick a conservative start profile.

        Never open on "high": JPEG-over-Socket.IO easily backpressures at 1280x720,
        which freezes the stream at survival. Stable ACK feedback can still step up.
        """
        width = int(width or 0)
        height = int(height or 0)
        fps = int(fps or 0)
        if width >= 900 or height >= 500 or fps >= 6:
            return "medium"
        if width >= 760 or height >= 420 or fps >= 4:
            return "low"
        return "survival"

    def _apply_profile(self, profile_name, reason, log=True):
        spec = self._profile_spec(profile_name)
        next_name = spec["name"]
        changed = next_name != self.profile_name
        self.profile_name = next_name
        self.width = spec["width"]
        self.height = spec["height"]
        self.fps = spec["fps"]
        self.jpeg_quality = spec["jpeg_quality"]
        self.max_in_flight_frames = spec["max_in_flight_frames"]
        if log and (changed or reason != "init"):
            logger.info(
                "TUNNEL_RELAY_PROFILE viewer=%s profile=%s size=%sx%s fps=%s quality=%s max_in_flight=%s reason=%s",
                self.viewer_id,
                self.profile_name,
                self.width,
                self.height,
                self.fps,
                self.jpeg_quality,
                self.max_in_flight_frames,
                reason,
            )
        return changed

    def step_down_profile(self, reason, *, capture_limited=False):
        current = self._profile_index(self.profile_name)
        next_index = min(len(TUNNEL_RELAY_PROFILE_ORDER) - 1, current + 1)
        if capture_limited:
            self._capture_profile_floor_index = max(
                getattr(self, "_capture_profile_floor_index", self._profile_index("medium")),
                next_index,
            )
        return self._apply_profile(TUNNEL_RELAY_PROFILE_ORDER[next_index], reason)

    def step_up_profile(self, reason):
        current = self._profile_index(self.profile_name)
        # Never auto-promote above medium. High (1280x720 JPEG) frequently
        # reintroduces pre-capture-backpressure even after a short good-ack streak.
        floor_index = max(
            self._profile_index("medium"),
            getattr(self, "_capture_profile_floor_index", self._profile_index("medium")),
        )
        next_index = max(floor_index, current - 1)
        return self._apply_profile(TUNNEL_RELAY_PROFILE_ORDER[next_index], reason)

    def _note_capture_latency(self, capture_ms):
        """Keep tunnel target FPS below the measured native capture wall time.

        MSS/WindowServer capture can take longer than the requested JPEG frame
        interval even when ACK RTT is healthy.  ACK-only adaptation then keeps
        asking for an impossible rate, which creates replaceable work and
        repeated pre-capture backpressure.  Two consecutive slow captures lower
        the profile; eight comfortably fast samples clear that capture floor so
        ACK feedback may recover the profile later.  This is a pacing decision,
        not a claim that the native capture tail was eliminated.
        """
        try:
            measured = float(capture_ms)
        except (TypeError, ValueError):
            return False
        if not math.isfinite(measured) or measured < 0:
            return False
        interval_ms = 1000.0 / max(1, int(self.fps))
        if measured > interval_ms * 1.25:
            self.capture_slow_streak += 1
            self.capture_fast_streak = 0
            if self.capture_slow_streak >= 2:
                self.capture_slow_streak = 0
                self.good_ack_streak = 0
                return self.step_down_profile(
                    f"capture-latency-{int(round(measured))}ms",
                    capture_limited=True,
                )
            return False
        if measured <= interval_ms * 0.75:
            self.capture_fast_streak += 1
            self.capture_slow_streak = 0
            if self.capture_fast_streak >= 8:
                self.capture_fast_streak = 0
                self._capture_profile_floor_index = max(
                    self._profile_index("medium"),
                    self._capture_profile_floor_index - 1,
                )
            return False
        self.capture_slow_streak = 0
        self.capture_fast_streak = 0
        return False

    def pending_frame_count(self):
        return len(self.inflight_frames)

    def should_wait_before_capture(self):
        return self.pending_frame_count() >= self.max_in_flight_frames

    def _can_prefetch_frame(self):
        """Allow one speculative capture only when it fits the send window.

        The current frame is not in ``inflight_frames`` until its JPEG has
        finished.  Starting a prefetch while one frame is already pending
        therefore creates a third effective slot for a two-frame window.  A
        slow ACK then leaves that detached capture waiting behind the full
        delivery window and turns a short backpressure episode into repeated
        coalescing/profile downshifts.  Keep the worker bounded to the actual
        in-flight budget: current frame plus prefetch must fit alongside the
        already sent frames.
        """
        return self.pending_frame_count() + 1 < max(1, int(self.max_in_flight_frames))

    @property
    def relay_scope(self):
        if not getattr(self, "producer_id", None) or not getattr(self, "_relay_binding", None):
            return None
        scope = {**self._relay_binding, 'producerId': self.producer_id,
                 'productionGeneration': self.production_generation}
        return scope if valid_relay_scope(scope) else None

    def _reset_relay_observation(self):
        self.expired_frame_count = 0
        self.unmatched_ack_count = 0
        self.timeout_count = 0
        self.coalesced_count = 0
        self.feedback_sequence = 0
        self.sample_sequence = 0
        self._pending_feedback_sample = None
        self._last_feedback_at_ms = None
        self._last_sent_at_ms = None
        self._last_ack_at_ms = None
        self._feedback_unavailable = False

    def bind_media_scope(self, binding):
        previous = self.relay_scope
        self._relay_binding = dict(binding) if binding else None
        if self.relay_scope != previous:
            self.inflight_frames.clear()
            self.ack_event.set()
            self._reset_relay_observation()

    def _increment(self, name, amount=1):
        setattr(self, name, min(self._safe_integer_max, getattr(self, name, 0) + amount))

    def expire_inflight(self, now_ms):
        expired = [fid for fid, meta in self.inflight_frames.items()
                   if now_ms - meta['sent_at_ms'] >= self._frame_slot_ttl_ms]
        for fid in expired:
            self.inflight_frames.pop(fid, None)
        if expired:
            self._increment('expired_frame_count', len(expired))
            self.ack_event.set()
        return len(expired)

    def drop_inflight_for_backpressure(self, reason):
        """Release stale delivery slots after a bounded ACK wait.

        A timed-out frame is no longer useful to a latest-frame relay. Keeping
        it in ``inflight_frames`` until the normal two-second TTL makes the
        next capture wait behind an old packet and turns a short transport
        stall into a long tail. The late ACK remains safely unmatched because
        the frame metadata is removed here.
        """
        dropped = len(self.inflight_frames)
        if dropped:
            # Keep the newest slot for feedback/diagnostics. It is the only
            # candidate that can still represent the latest frame; older
            # slots are the backlog that causes the long tail.
            newest_id = max(self.inflight_frames)
            newest = self.inflight_frames[newest_id]
            self.inflight_frames.clear()
            if dropped > 1:
                self.inflight_frames[newest_id] = newest
                dropped -= 1
            # These frames were intentionally coalesced by the latest-frame
            # policy; they did not expire by age and must not look like a
            # transport timeout in the feedback summary.
            self._increment('coalesced_count', dropped)
            self.ack_event.set()
            logger.debug(
                "Tunnel relay dropped stale frames viewer=%s count=%s reason=%s",
                self.viewer_id, dropped, reason,
            )
        return dropped

    async def emit_feedback_if_due(self, now_ms):
        scope = self.relay_scope
        if not scope or self.suspended or self._feedback_unavailable:
            return
        if self._last_feedback_at_ms is not None and now_ms - self._last_feedback_at_ms < 1000:
            return
        if self.feedback_sequence >= RELAY_SAFE_INTEGER:
            self._feedback_unavailable = True
            logger.warning('Tunnel relay feedback sequence exhausted; observation unavailable')
            return
        self.feedback_sequence += 1
        self._last_feedback_at_ms = now_ms
        sample = self._pending_feedback_sample
        self._pending_feedback_sample = None
        ages = [now_ms - meta['sent_at_ms'] for meta in self.inflight_frames.values()]
        payload = {
            'relayFrameSchemaVersion': 1, 'relayScope': scope, 'viewerId': self.viewer_id,
            'feedbackSequence': self.feedback_sequence, 'sample': sample,
            'pendingCount': self.pending_frame_count(),
            'oldestPendingAgeMs': max(ages) if ages else None,
            'expiredCount': self.expired_frame_count, 'unmatchedAckCount': self.unmatched_ack_count,
            'timeoutCount': self.timeout_count, 'coalescedCount': self.coalesced_count,
            'lastSentAgeMs': None if self._last_sent_at_ms is None else max(0, now_ms - self._last_sent_at_ms),
            'lastAckAgeMs': None if self._last_ack_at_ms is None else max(0, now_ms - self._last_ack_at_ms),
        }
        try:
            await self.sio.emit('relay-frame-feedback', payload)
        except Exception:
            # Diagnostics never stop or queue the media producer.
            logger.debug('Tunnel relay feedback emit failed')

    def _production_is_current(self, generation, scope):
        return (self.enabled and not self.suspended and generation == self.production_generation
                and scope == self.relay_scope
                and (self._authority_is_current is None or self._authority_is_current()))

    def _capture_transport_token(self):
        """Freeze producer identity and the exact transport accounting owner."""
        try:
            scope = self.relay_scope
            sio = self.sio
            eio = sio.eio
            return (asyncio.current_task(), self.production_generation,
                    dict(scope) if scope is not None else None,
                    sio, eio, eio.queue, eio.write_loop_task)
        except Exception:
            return None

    def _transport_token_is_current(self, token):
        try:
            task, generation, scope, sio, eio, queue, writer = token
            return bool(
                self.enabled and not self.suspended and self.viewer_id
                and self.task is task and asyncio.current_task() is task
                and self._production_is_current(generation, scope)
                and self.sio is sio and sio.eio is eio
                and eio.queue is queue and eio.write_loop_task is writer
                and sio.connected and eio.state == 'connected'
                and writer is not None and not writer.done()
                and callable(queue.join)
            )
        except Exception:
            return False

    async def _wait_for_transport_admission(self, token):
        # qsize misses packets already held by the writer. Only join includes
        # those unfinished packets; its timeout never grants admission.
        if not self._transport_token_is_current(token):
            await asyncio.sleep(0.25)
            return False
        started = time.monotonic()
        try:
            await asyncio.wait_for(token[5].join(), timeout=0.25)
        except asyncio.TimeoutError:
            self._record_transport_admission_wait(
                max(0.0, (time.monotonic() - started) * 1000), timed_out=True)
            return False
        except Exception:
            self._record_transport_admission_wait(
                max(0.0, (time.monotonic() - started) * 1000), timed_out=True)
            await asyncio.sleep(0.25)
            return False
        self._record_transport_admission_wait(
            max(0.0, (time.monotonic() - started) * 1000), timed_out=False)
        if not self._transport_token_is_current(token):
            await asyncio.sleep(0.25)
            return False
        return True

    def _record_transport_admission_wait(self, wait_ms, *, timed_out=False):
        try:
            value = float(wait_ms)
        except (TypeError, ValueError):
            return
        if not math.isfinite(value) or value < 0:
            return
        self._transport_admission_wait_ms = value
        self._transport_admission_waits_ms.append(value)
        if timed_out:
            self._transport_admission_timeout_count = min(
                RELAY_SAFE_INTEGER, self._transport_admission_timeout_count + 1)

    def _transport_admission_stats(self):
        values = sorted(self._transport_admission_waits_ms)
        if not values:
            return None, None, 0
        index = max(0, min(len(values) - 1, int(round(0.95 * len(values))) - 1))
        return values[index], values[-1], len(values)

    def _record_ack_feedback(self, latency_ms):
        try:
            latency_ms = float(latency_ms)
        except (TypeError, ValueError):
            return

        self.last_ack_latency_ms = max(0.0, latency_ms)
        # A successful ACK closes a transient queue episode. Do not carry one
        # old timeout into a later, unrelated backpressure window.
        self.backpressure_timeout_streak = 0
        self.stats_ack_latency_ms += self.last_ack_latency_ms
        self.stats_ack_samples += 1

        pending = self.pending_frame_count()
        if self.last_ack_latency_ms >= 1000 or pending >= self.max_in_flight_frames:
            self.good_ack_streak = 0
            self.step_down_profile(f"ack-latency-{int(self.last_ack_latency_ms)}ms")
            return

        if self.last_ack_latency_ms <= 250 and pending <= 1:
            self.good_ack_streak += 1
            if self.good_ack_streak >= 4:
                self.good_ack_streak = 0
                self.step_up_profile(f"stable-ack-{int(self.last_ack_latency_ms)}ms")
        else:
            self.good_ack_streak = 0

    async def start(self, viewer_id, width=960, height=540, fps=8, *, authority_is_current=None, media_scope=None):
        operation = await self.stop()
        # stop() reserves its generation before awaiting the old producer. A
        # newer stop/start invalidates this continuation even on a detached relay.
        if operation != self._lifecycle_generation or (
            authority_is_current is not None and not authority_is_current()
        ):
            return False
        retiring = TunnelRelayStreamer._retiring_worker
        if retiring is not None and not retiring.stopped:
            return False
        self.viewer_id = viewer_id
        self._apply_profile(self._pick_initial_profile(width, height, fps), reason="start", log=False)
        self.frame_id = 0
        self.last_acked_frame_id = 0
        self.inflight_frames = {}
        self.ack_event.clear()
        self.stats_started_at = time.monotonic()
        self.stats_frames = 0
        self.stats_acked = 0
        self.stats_bytes = 0
        self.stats_encode_ms = 0.0
        self.stats_ack_latency_ms = 0.0
        self.stats_ack_samples = 0
        self.stats_timeout_count = 0
        self.good_ack_streak = 0
        self.backpressure_timeout_streak = 0
        self.last_ack_latency_ms = None
        self._transport_admission_waits_ms.clear()
        self._transport_admission_wait_ms = None
        self._transport_admission_timeout_count = 0
        self.capture_slow_streak = 0
        self.capture_fast_streak = 0
        self.suspended = False
        self.production_generation += 1
        self.producer_id = str(uuid.uuid4())
        self._relay_binding = dict(media_scope) if media_scope else None
        self._authority_is_current = authority_is_current
        self._capture_profile_floor_index = self._profile_index(self.profile_name)
        self._reset_relay_observation()
        self.enabled = True
        self.task = asyncio.create_task(self._run())
        logger.info(
            "Tunnel relay stream started viewer=%s profile=%s size=%sx%s fps=%s quality=%s max_in_flight=%s",
            self.viewer_id,
            self.profile_name,
            self.width,
            self.height,
            self.fps,
            self.jpeg_quality,
            self.max_in_flight_frames,
        )

    async def stop(self):
        self._lifecycle_generation = getattr(self, "_lifecycle_generation", 0) + 1
        operation = self._lifecycle_generation
        self.production_generation += 1
        self.enabled = False
        self.suspended = False
        self.inflight_frames = {}
        self.ack_event.set()
        self._relay_binding = None
        self._reset_relay_observation()
        closing_task = self.task
        worker = getattr(self, '_jpeg_worker', None)
        if worker is not None:
            TunnelRelayStreamer._retiring_worker = worker
            worker.invalidate(self.production_generation)
        self.task = None
        if closing_task:
            closing_task.cancel()
            try:
                await closing_task
            except asyncio.CancelledError:
                pass
        if worker is not None:
            if await worker.stop():
                if TunnelRelayStreamer._retiring_worker is worker:
                    TunnelRelayStreamer._retiring_worker = None
                if self._jpeg_worker is worker:
                    self._jpeg_worker = None
        # A timed-out worker stays retained and forbids another native thread.
        return operation

    def set_suspended(self, suspended, *, media_scope=None, authority_is_current=None):
        """Pause production without tearing down the relay task lifecycle."""
        suspended = bool(suspended)
        self.suspended = suspended
        if suspended:
            # Invalidate queued work; tolerate one already in-flight emit.
            self.inflight_frames = {}
            self.production_generation += 1
            self.ack_event.set()
        else:
            self.production_generation += 1
            self.ack_event.set()
        if media_scope is not None:
            self._relay_binding = dict(media_scope)
        if authority_is_current is not None:
            self._authority_is_current = authority_is_current
        self.inflight_frames.clear()
        self._reset_relay_observation()
        worker = getattr(self, '_jpeg_worker', None)
        if worker is not None:
            worker.invalidate(self.production_generation)
        return self.production_generation

    def ack(self, frame_id, latency_ms=None, *, relay_scope=None, relay_frame_schema_version=None):
        now_ms = time.monotonic() * 1000.0
        self.expire_inflight(now_ms)
        if (self.relay_scope is not None and (
                type(relay_frame_schema_version) is not int or relay_frame_schema_version != 1
                or not valid_relay_scope(relay_scope) or relay_scope != self.relay_scope)):
            self._increment('unmatched_ack_count')
            return False
        if not valid_relay_integer(frame_id, 1):
            self._increment('unmatched_ack_count')
            return False
        meta = self.inflight_frames.get(frame_id)
        if not meta or meta.get('generation') != self.production_generation or meta.get('relayScope') != self.relay_scope:
            self._increment('unmatched_ack_count')
            return False
        self.inflight_frames.pop(frame_id, None)
        self.ack_event.set()
        self.last_acked_frame_id = max(self.last_acked_frame_id, frame_id)
        measured_ms = relay_ack_duration_ms(meta.get('sent_at_ms'), now_ms)
        if measured_ms is None:
            return False
        self.stats_acked += 1
        self._last_ack_at_ms = now_ms
        self._record_ack_feedback(measured_ms)
        if self.relay_scope and not self._feedback_unavailable:
            if self.sample_sequence >= RELAY_SAFE_INTEGER:
                self._feedback_unavailable = True
                logger.warning('Tunnel relay sample sequence exhausted; observation unavailable')
            else:
                self.sample_sequence += 1
                if self._pending_feedback_sample is not None:
                    self._increment('coalesced_count')
                self._pending_feedback_sample = {'sampleSequence': self.sample_sequence,
                                                'relayFrameAckRttMs': measured_ms}
        return True

    def note_ack_timeout(self, reason):
        self.stats_timeout_count += 1
        self._increment('timeout_count')
        self.good_ack_streak = 0
        self.backpressure_timeout_streak += 1
        # One writer/ACK timeout is often a transient queue turn. Keep the
        # current profile until the same bounded episode produces two
        # consecutive timeouts; sustained pressure still steps down one level
        # at a time and remains visible through timeout_count.
        if self.backpressure_timeout_streak < 2:
            return False
        self.backpressure_timeout_streak = 0
        return self.step_down_profile(reason)

    def should_wait_for_ack(self):
        return (self.frame_id - self.last_acked_frame_id) > self.max_in_flight_frames

    async def _run(self):
        self._jpeg_worker = RelayFrameWorker(RelayJpegProcessor())
        self._jpeg_worker.invalidate(self.production_generation)
        # The split worker can accept one speculative latest frame while the
        # current frame is being encoded/emitted.  Keep that future local so
        # there is never more than one prefetched request or unbounded task
        # growth.  Legacy test/fallback workers keep the original serial path.
        prefetch_future = None
        prefetch_token = None

        def relay_request(token):
            production_generation, relay_scope = token[1:3]
            return {
                'generation': production_generation,
                'relayScope': relay_scope,
                'width': self.width,
                'height': self.height,
                'quality': self.jpeg_quality,
            }

        def submit_request(request):
            # Actual workers return an asyncio Future; fixture workers often
            # expose an async method. ensure_future handles both without
            # moving native work onto the event loop.
            return asyncio.ensure_future(self._jpeg_worker.submit_latest(request))

        while self.enabled and self.viewer_id and self.task is asyncio.current_task():
            frame_interval = 1 / max(1, self.fps)
            ack_timeout = max(0.35, min(1.5, frame_interval * 4))
            if self.suspended:
                # No new capture/encode/emit while media is intentionally suspended.
                if prefetch_future is not None:
                    self._jpeg_worker.invalidate(self.production_generation)
                    prefetch_future = None
                    prefetch_token = None
                await asyncio.sleep(max(0.05, frame_interval))
                continue
            self.expire_inflight(time.monotonic() * 1000.0)
            try:
                authority_current = self._authority_is_current is None or self._authority_is_current()
            except Exception:
                authority_current = False
            if not authority_current:
                self.inflight_frames.clear()
                self.ack_event.set()
                if prefetch_future is not None:
                    self._jpeg_worker.invalidate(self.production_generation)
                    prefetch_future = None
                    prefetch_token = None
                await asyncio.sleep(max(0.05, frame_interval))
                continue
            using_prefetch = prefetch_future is not None
            token = prefetch_token if using_prefetch else self._capture_transport_token()
            if not using_prefetch and not await self._wait_for_transport_admission(token):
                continue
            await self.emit_feedback_if_due(time.monotonic() * 1000.0)
            if not self._transport_token_is_current(token):
                if using_prefetch:
                    self._jpeg_worker.invalidate(self.production_generation)
                    prefetch_future = None
                    prefetch_token = None
                await asyncio.sleep(0.25)
                continue
            if self.should_wait_before_capture():
                try:
                    await asyncio.wait_for(self.ack_event.wait(), timeout=ack_timeout)
                    self.ack_event.clear()
                    continue
                except asyncio.TimeoutError:
                    self.ack_event.clear()
                    logger.debug(
                        "Tunnel relay backpressure timeout viewer=%s pending=%s profile=%s",
                        self.viewer_id,
                        self.pending_frame_count(),
                        self.profile_name,
                    )
                    self.note_ack_timeout("pre-capture-backpressure")
                    self.drop_inflight_for_backpressure("pre-capture-timeout")
                    self.expire_inflight(time.monotonic() * 1000.0)
                    continue

            started = time.monotonic()
            production_generation, relay_scope = token[1:3]
            try:
                if not self._transport_token_is_current(token):
                    await asyncio.sleep(0.25)
                    continue
                if using_prefetch:
                    frame_future = prefetch_future
                    prefetch_future = None
                    prefetch_token = None
                else:
                    frame_future = submit_request(relay_request(token))
                # Submit one bounded speculative request immediately after the
                # current capture is admitted. The worker's hand-off guard
                # preserves the current frame while its encode is claimed.
                if (prefetch_future is None
                        and getattr(self._jpeg_worker, 'pipeline_enabled', False)
                        and self._can_prefetch_frame()
                        and self._transport_token_is_current(token)):
                    prefetch_token = token
                    prefetch_future = submit_request(relay_request(token))
                frame = await frame_future
                if frame is None or not self._transport_token_is_current(token):
                    await asyncio.sleep(0.25)
                    continue
                if isinstance(frame, dict):
                    self._note_capture_latency(frame.get("captureMs"))
                jpeg_bytes = frame['data']
                encode_ms = frame['encodeMs']
                self.frame_id += 1
                frame_id = self.frame_id
                sent_at_ms = time.monotonic() * 1000.0
                self.inflight_frames[frame_id] = {
                    "sent_at_ms": sent_at_ms,
                    "generation": production_generation,
                    "relayScope": relay_scope,
                    "profile": self.profile_name,
                    "quality": self.jpeg_quality,
                    "width": frame['width'],
                    "height": frame['height'],
                }
                if not self._transport_token_is_current(token):
                    self.inflight_frames.pop(frame_id, None)
                    await asyncio.sleep(0.25)
                    continue
                try:
                    await token[3].emit("relay-frame", {
                        **({"relayFrameSchemaVersion": 1, "relayScope": relay_scope} if relay_scope else {}),
                        "viewerId": self.viewer_id,
                        "frameId": frame_id,
                        "width": frame['width'],
                        "height": frame['height'],
                        "timestamp": int(time.time() * 1000),
                        "mime": "image/jpeg",
                        "bytes": len(jpeg_bytes),
                        "profile": self.profile_name,
                        "quality": self.jpeg_quality,
                        "maxInFlightFrames": self.max_in_flight_frames,
                        "productionGeneration": production_generation,
                        "data": jpeg_bytes,
                    })
                    if self._production_is_current(production_generation, relay_scope):
                        self._last_sent_at_ms = sent_at_ms
                    self.stats_frames += 1
                    self.stats_bytes += len(jpeg_bytes)
                    self.stats_encode_ms += encode_ms
                except Exception:
                    self.inflight_frames.pop(frame_id, None)
                    self.ack_event.set()
                    raise
            except asyncio.TimeoutError:
                logger.debug("Tunnel relay frame ack timeout viewer=%s frame=%s", self.viewer_id, self.frame_id)
                self.note_ack_timeout("post-send-backpressure")
                self.drop_inflight_for_backpressure("post-send-timeout")
            except ValueError:
                # Buffer limits stop this media task; never silently resize.
                self.enabled = False
                logger.warning('Tunnel relay stopped: buffer budget exceeded')
            except Exception as e:
                logger.warning('Tunnel relay frame failed: %s', type(e).__name__)
            finally:
                frame = jpeg_bytes = None

            elapsed = time.monotonic() - started
            now = time.monotonic()
            if now - self.stats_started_at >= 5:
                duration = max(0.001, now - self.stats_started_at)
                avg_kb = (self.stats_bytes / max(1, self.stats_frames)) / 1024
                avg_encode = self.stats_encode_ms / max(1, self.stats_frames)
                avg_ack_latency = self.stats_ack_latency_ms / max(1, self.stats_ack_samples)
                transport_admission_p95, transport_admission_max, transport_admission_count = (
                    self._transport_admission_stats())
                logger.info(
                    "TUNNEL_RELAY_STATS viewer=%s profile=%s fps=%.1f sent=%s acked=%s pending=%s timeouts=%s avg_kb=%.1f avg_encode_ms=%.1f avg_ack_ms=%.1f transport_admit_count=%s transport_admit_p95_ms=%s transport_admit_max_ms=%s transport_admit_timeouts=%s size=%sx%s quality=%s max_in_flight=%s",
                    self.viewer_id,
                    self.profile_name,
                    self.stats_frames / duration,
                    self.stats_frames,
                    self.stats_acked,
                    self.pending_frame_count(),
                    self.stats_timeout_count,
                    avg_kb,
                    avg_encode,
                    avg_ack_latency,
                    transport_admission_count,
                    None if transport_admission_p95 is None else round(transport_admission_p95, 1),
                    None if transport_admission_max is None else round(transport_admission_max, 1),
                    self._transport_admission_timeout_count,
                    self.width,
                    self.height,
                    self.jpeg_quality,
                    self.max_in_flight_frames,
                )
                self.stats_started_at = now
                self.stats_frames = 0
                self.stats_acked = 0
                self.stats_bytes = 0
                self.stats_encode_ms = 0.0
                self.stats_ack_latency_ms = 0.0
                self.stats_ack_samples = 0
                self.stats_timeout_count = 0
            await asyncio.sleep(max(0.001, frame_interval - elapsed))


def format_keyboard_command(action, payload):
    key = payload.get("key") or payload.get("code") or ""
    mods = payload.get("modifiers") or {}
    parts = []
    if mods.get("meta"):
        parts.append("⌘")
    if mods.get("ctrl"):
        parts.append("Ctrl")
    if mods.get("alt"):
        parts.append("⌥")
    if mods.get("shift"):
        parts.append("⇧")

    if key in ("Meta", "Control", "Alt", "Shift"):
        if key == "Meta":
            key = "⌘"
        elif key == "Alt":
            key = "⌥"
        elif key == "Shift":
            key = "⇧"
    elif len(key) == 1:
        key = key.upper()

    command = "+".join(parts + ([key] if key else []))
    arrow = "↓" if action == "keydown" else "↑"
    return f"{arrow}{command or key}"


def ice_candidate_type_from_sdp(candidate_sdp: str) -> str:
    text = str(candidate_sdp or "").strip()
    if text.startswith("candidate:"):
        text = text[len("candidate:"):]
    parts = text.split()
    if "typ" in parts:
        idx = parts.index("typ")
        if idx + 1 < len(parts):
            return str(parts[idx + 1]).lower()
    return ""


def should_emit_ice_candidate(mode, candidate_sdp: str) -> bool:
    normalized = normalize_network_mode(mode) or "auto"
    if normalized != "relay":
        return True
    return ice_candidate_type_from_sdp(candidate_sdp) == "relay"


def filter_sdp_ice_candidates(mode, sdp: str) -> str:
    normalized = normalize_network_mode(mode) or "auto"
    if normalized != "relay" or not sdp:
        return sdp
    lines = str(sdp).splitlines()
    kept = []
    for line in lines:
        if line.startswith("a=candidate:"):
            candidate = line[len("a="):]
            if not should_emit_ice_candidate(normalized, candidate):
                continue
        kept.append(line)
    # Preserve whether original ended with a trailing newline.
    body = "\r\n".join(kept)
    if str(sdp).endswith("\n"):
        return body + ("\r\n" if "\r\n" in str(sdp) else "\n")
    return body


def parse_ice_candidate(candidate_str):
    """Parse ICE candidate string into components for RTCIceCandidate"""
    try:
        if candidate_str.startswith('candidate:'):
            candidate_str = candidate_str[10:]

        parts = candidate_str.split()
        if len(parts) < 7:
            return None

        foundation = parts[0]
        component = int(parts[1])
        protocol = parts[2]
        priority = int(parts[3])
        ip = parts[4]
        port = int(parts[5])
        type_ = parts[7] if len(parts) > 7 else 'host'

        relatedAddress = None
        relatedPort = None
        if 'raddr' in parts:
            raddr_idx = parts.index('raddr')
            if raddr_idx + 1 < len(parts):
                relatedAddress = parts[raddr_idx + 1]
        if 'rport' in parts:
            rport_idx = parts.index('rport')
            if rport_idx + 1 < len(parts):
                try:
                    relatedPort = int(parts[rport_idx + 1])
                except:
                    pass

        # Replace mDNS with localhost
        if '.local' in ip:
            ip = '127.0.0.1'

        return {
            'foundation': foundation,
            'component': component,
            'protocol': protocol,
            'priority': priority,
            'ip': ip,
            'port': port,
            'type': type_,
            'relatedAddress': relatedAddress,
            'relatedPort': relatedPort
        }
    except Exception as e:
        logger.error(f"Failed to parse ICE candidate: {e}")
        return None


class ScreenCaptureTrack(VideoStreamTrack):
    """Captures screen using MSS library with continuous background capture."""

    kind = "video"

    def __init__(self, target_fps=20, max_width=1280, max_height=720, *, frame_trace_context=None,
                 capture_strategy=None):
        super().__init__()
        if capture_strategy is not None and not isinstance(capture_strategy, CaptureExperiment):
            raise TypeError("capture_strategy must be a CaptureExperiment or None")
        requested_capture_backend = os.environ.get("WRD_CAPTURE_BACKEND", "mss")
        try:
            # Keep the historical host.MSS seam for fixtures and the default
            # production path; experimental backends are selected explicitly.
            self.sct = (MSS() if str(requested_capture_backend or "mss").strip().lower() in {"", "mss"}
                        else create_capture_backend(requested_capture_backend))
        except Exception:
            # A backend experiment must never take the production Host down.
            # Keep the requested/active distinction in the startup log so an
            # A/B run cannot be mistaken for CoreGraphics evidence after fallback.
            logger.warning("Capture backend unavailable; falling back to MSS")
            self.sct = create_capture_backend("mss")
        self._capture_backend_requested = str(requested_capture_backend or "mss").strip().lower() or "mss"
        self._capture_backend_name = getattr(self.sct, "name", "mss")
        self._capture_resource_owner = CaptureResourceOwner(self.sct)
        self.monitor = select_capture_monitor(self.sct.monitors, fallback_monitors=get_screeninfo_monitors())
        self.frame_count = 0
        self.last_time = time.monotonic()
        self._frame_clock = RtpFrameClock()
        self._last_frame_time = 0
        self._target_fps = target_fps
        self._capture_strategy = capture_strategy
        # A production Relay session must not let OpenCV's worker pool compete
        # with libx264 on every frame.  The isolated capture experiment already
        # carries this setting; apply it before the first resize.
        if HAS_CV2 and capture_strategy is not None:
            opencv_threads = getattr(capture_strategy, "opencv_threads", None)
            if opencv_threads is not None:
                cv2.setNumThreads(int(opencv_threads))
        self._frame_interval = 1.0 / target_fps
        self._max_width = max_width
        self._max_height = max_height
        self._target_generation = 0
        self._target_lock = threading.Lock()
        self._pending_input_ids = set()
        self._pending_input_data = []
        self._pending_input_lock = threading.Lock()
        self._timing_seq = 0
        # Frame timing is diagnostic-only. Preserve every input-associated
        # timing row, while sampling idle media rows so the observation stream
        # cannot congest the same reliable SCTP channel used for control.
        self._frame_timing_sample_seq = 0
        self._last_frame_timing_send_ns = 0
        self._process_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="imgproc")
        self._timing_totals = {
            "sleep": 0.0,
            "pause_wait": 0.0,
            "capture_wait": 0.0,
            "convert": 0.0,
            "total": 0.0,
        }
        self._timing_count = 0
        self._ps_count = 0

        # Continuous background capture: thread runs sct.grab() in a loop,
        # main thread reads latest screenshot without blocking.
        self._capture_lock = threading.Lock()
        self._capture_buffer = None
        self._capture_seq = 0
        self._capture_bounds_ns = {}
        self._last_consumed_seq = -1
        self._last_fresh_capture_ns = None
        self._fresh_capture_count = 0
        self._output_count = 0
        self._reused_output_count = 0
        self._capture_running = True
        self._activity_condition = threading.Condition()
        self._suspended = False
        self._capture_generation = 0
        self._capture_observation = CaptureObservation()
        self._capture_cadence = CaptureCadenceObserver()

        # Cache last processed frame for reuse when capture starves
        self._last_img = None
        self._last_img_shape = (0, 0)
        self._last_img_target_generation = -1
        self._last_img_capture = (0, None)
        self._reuse_count = 0
        self._total_reuse = 0

        # Capture thread timing
        self._capture_total_time = 0.0
        self._capture_total_count = 0
        self._capture_last_log = time.time()
        self._frame_trace_context = frame_trace_context
        self._last_trace_send_ns = 0
        self._trace_interval = {
            "captures": 0,
            "outputs": 0,
            "outputsWithCapture": 0,
            "reusedOutputs": 0,
            "cpuStartedNs": time.process_time_ns(),
        }
        self._trace_interval_lock = threading.Lock()
        self._host_ref = None
        self._capture_shutdown_join = 'not-requested'
        self._executor_shutdown_requested = False
        # Every field visible to a fast worker exists before Thread.start().
        self._capture_thread = threading.Thread(target=self._capture_loop, daemon=True)
        try:
            self._capture_thread.start()
        except BaseException:
            # A start failure can race a late worker entry. Stop first, then
            # atomically claim fallback closure only if no worker owns it.
            with self._activity_condition:
                self._capture_running = False
                self._capture_generation += 1
                self._activity_condition.notify_all()
            self._capture_resource_owner.close_unclaimed()
            self.sct = None
            self._executor_shutdown_requested = True
            self._process_executor.shutdown(wait=False)
            raise

        logger.info(
            "ScreenCaptureTrack initialized: %s, target_fps=%s, max_resolution=%sx%s, cv2=%s, capture_backend=%s, requested_backend=%s, frame_trace=%s",
            self.monitor,
            target_fps,
            max_width,
            max_height,
            HAS_CV2,
            self._capture_backend_name,
            self._capture_backend_requested,
            bool(self._frame_trace_context),
        )

    def _capture_loop(self):
        """Continuously capture screenshots with unchanged media-profile pacing."""
        cadence = getattr(self, '_capture_cadence', None)

        def observe(observer, name, *args, **kwargs):
            # Only instrumentation is fail-open; native/business exceptions keep
            # their original behavior, including the existing 5ms error retry.
            try:
                if observer is not None:
                    return getattr(observer, name)(*args, **kwargs)
            except Exception:
                pass

        def cadence_now():
            if cadence is not None:
                try:
                    return time.monotonic_ns()
                except Exception:
                    return None
            return None

        def phase(name):
            if cadence is not None:
                observe(cadence, 'phase', name, cadence_now())

        def difference(end, start):
            return end - start if type(end) is int and type(start) is int else None

        def current_thread_cpu_ns():
            try:
                return time.thread_time_ns()
            except Exception:
                return None

        owner = self._capture_resource_owner
        resource = owner.claim_worker()
        if resource is None:
            return
        try:
            while self._capture_running:
                phase('activity-gate')
                with self._activity_condition:
                    while self._capture_running and self._suspended:
                        observe(cadence, 'break_continuity', 'suspended')
                        phase('suspended')
                        self._activity_condition.wait(timeout=0.2)
                    if not self._capture_running:
                        break
                phase('target-config')
                with self._target_lock:
                    target_fps = self._target_fps
                    target_generation = getattr(self, '_target_generation', 0)
                capture_generation = getattr(self, '_capture_generation', 0)
                _min_interval = 1.0 / self.capture_fps_for_target(target_fps, capture_strategy=self._capture_strategy)
                grab_completed = False
                captured = False
                publish_wait_started_ns = publish_entered_ns = publish_exited_ns = None
                # Mark the phase before the original wall/CPU grab bracket. Cycle
                # aggregation is deferred until that bracket has finished, so its
                # CPU belongs to postGrab rather than grab/non-CPU time.
                phase('grab')
                grab_started_ns = time.monotonic_ns()
                try:
                    # Gate again immediately before MSS grab.
                    if self._suspended or not self._capture_running:
                        observe(cadence, 'break_continuity', 'suspended' if self._suspended else 'stopped')
                        continue
                    cpu_started_ns = current_thread_cpu_ns()
                    observe(self._capture_observation, 'begin', grab_started_ns, thread_cpu_ns=cpu_started_ns)
                    try:
                        shot = resource.grab(self.monitor)
                    except Exception:
                        cpu_finished_ns = current_thread_cpu_ns()
                        grab_finished_ns = time.monotonic_ns()
                        observe(self._capture_observation, 'finish', grab_finished_ns, succeeded=False,
                                thread_cpu_ns=cpu_finished_ns)
                        observe(cadence, 'start', grab_started_ns,
                            capture_generation=capture_generation, target_generation=target_generation,
                            min_interval_ns=int(_min_interval * 1_000_000_000))
                        raise
                    cpu_finished_ns = current_thread_cpu_ns()
                    grab_finished_ns = time.monotonic_ns()
                    grab_completed = True
                    observe(self._capture_observation, 'finish', grab_finished_ns, succeeded=True,
                            thread_cpu_ns=cpu_finished_ns)
                    observe(cadence, 'start', grab_started_ns,
                        capture_generation=capture_generation, target_generation=target_generation,
                        min_interval_ns=int(_min_interval * 1_000_000_000))
                    phase('publish')
                    publish_wait_started_ns = cadence_now()
                    with self._capture_lock:
                        publish_entered_ns = cadence_now()
                        if (not self._capture_running or self._suspended or
                                capture_generation != self._capture_generation):
                            observe(cadence, 'break_continuity', 'discarded')
                            continue
                        self._capture_buffer = shot
                        self._capture_seq += 1
                        self._last_fresh_capture_ns = grab_finished_ns
                        self._fresh_capture_count = int(getattr(self, '_fresh_capture_count', 0) or 0) + 1
                        self._capture_bounds_ns[self._capture_seq] = (grab_started_ns, grab_finished_ns)
                        captured = True
                        while len(self._capture_bounds_ns) > 2048:
                            self._capture_bounds_ns.pop(next(iter(self._capture_bounds_ns)))
                        publish_exited_ns = cadence_now()
                    phase('post-publish')
                    if captured and self._frame_trace_context is not None:
                        self._increment_trace_interval(captures=1)
                    with self._activity_condition:
                        self._activity_condition.notify_all()
                except Exception:
                    if cadence is not None and grab_completed and captured:
                        # Publication already happened even if trace/notification
                        # failed. Count its outcome, then break before any interval
                        # can be admitted across the existing error retry.
                        failed_post_ns = cadence_now()
                        observe(cadence, 'finish', grab_finished_ns=grab_finished_ns,
                            post_grab_finished_ns=failed_post_ns, sleep_started_ns=failed_post_ns,
                            sleep_finished_ns=failed_post_ns, sleep_requested_ns=0,
                            publish_lock_wait_ns=difference(publish_entered_ns, publish_wait_started_ns),
                            publish_critical_ns=difference(publish_exited_ns, publish_entered_ns), published=True)
                    observe(cadence, 'break_continuity', 'publish-error' if grab_completed else 'error')
                    phase('error')
                    time.sleep(0.005)
                    continue
                # This is the original elapsed endpoint and >1ms pacing policy.
                post_grab_finished_ns = time.monotonic_ns()
                elapsed = (post_grab_finished_ns - grab_started_ns) / 1_000_000_000
                sleep_time = max(0.0, _min_interval - elapsed)
                phase('pacing')
                sleep_started_ns = cadence_now()
                if sleep_time > 0.001:
                    time.sleep(sleep_time)
                sleep_finished_ns = cadence_now() if sleep_time > 0.001 else sleep_started_ns
                if cadence is not None:
                    observe(cadence, 'finish', grab_finished_ns=grab_finished_ns,
                        post_grab_finished_ns=post_grab_finished_ns,
                        sleep_started_ns=sleep_started_ns, sleep_finished_ns=sleep_finished_ns,
                        sleep_requested_ns=int(sleep_time * 1_000_000_000) if sleep_time > 0.001 else 0,
                        publish_lock_wait_ns=difference(publish_entered_ns, publish_wait_started_ns),
                        publish_critical_ns=difference(publish_exited_ns, publish_entered_ns), published=captured)
        finally:
            observe(cadence, 'break_continuity', 'stopped')
            phase('stopped')
            owner.close_worker()

    def set_suspended(self, suspended):
        """Gate MSS capture/conversion. Returns capture_seq baseline at transition."""
        suspended = bool(suspended)
        with self._activity_condition:
            was = self._suspended
            self._suspended = suspended
            if was != suspended:
                self._release_input_frame_reservations()
                self._capture_generation += 1
            self._activity_condition.notify_all()
        if suspended:
            with self._capture_lock:
                self._capture_buffer = None
                getattr(self, "_capture_bounds_ns", {}).clear()
                self._last_img = None
                self._last_img_target_generation = -1
                self._last_img_capture = (0, None)
            with self._pending_input_lock:
                self._pending_input_ids.clear()
                self._pending_input_data.clear()
        else:
            self._last_frame_time = 0
        return int(self._capture_seq or 0)

    def wait_for_fresh_capture(self, after_seq, timeout=0.5):
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._activity_condition:
            while self._capture_running and not self._suspended and self._capture_seq <= after_seq:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._activity_condition.wait(timeout=remaining)
        return self._capture_seq > after_seq

    async def shutdown(self):
        """Async shutdown: never blocks the event loop."""
        self._release_input_frame_reservations()
        with self._activity_condition:
            self._capture_running = False
            self._suspended = False
            self._capture_generation += 1
            self._activity_condition.notify_all()
        thread = getattr(self, '_capture_thread', None)
        try:
            if thread is not None and thread.is_alive():
                self._capture_shutdown_join = 'pending'
                try:
                    await asyncio.to_thread(thread.join, timeout=2.0)
                except asyncio.CancelledError:
                    self._capture_shutdown_join = 'unknown'
                    raise
                except Exception:
                    self._capture_shutdown_join = 'unknown'
                else:
                    self._capture_shutdown_join = 'pending' if thread.is_alive() else 'returned'
        finally:
            # Request-only executor evidence; wait=False proves no termination.
            self._executor_shutdown_requested = True
            self._process_executor.shutdown(wait=False)
            # A late grab keeps its worker-local native resource, but cannot
            # publish after the stop flag/generation changed. No caller close.
            with self._capture_lock:
                self._capture_buffer = None
                self._capture_bounds_ns.clear()
            with self._pending_input_lock:
                self._pending_input_ids.clear()
                self._pending_input_data.clear()
            self._last_img = None
            self._last_img_shape = (0, 0)
            self._last_img_capture = (0, None)
            self._frame_trace_context = None
            self.sct = None

    def capture_observation_snapshot(self, now_ns):
        """Read scalar operation evidence without waiting for capture or output."""
        observation = getattr(self, '_capture_observation', None)
        if observation is None:
            return unavailable_capture_observation()
        thread = getattr(self, '_capture_thread', None)
        running = bool(getattr(self, '_capture_running', False))
        suspended = bool(getattr(self, '_suspended', False))
        thread_alive = bool(thread is not None and thread.is_alive())
        thread_started = thread is not None and thread.ident is not None
        result = observation.snapshot(now_ns, running=running, suspended=suspended,
                                      thread_alive=thread_alive, thread_started=thread_started)
        cadence = getattr(self, '_capture_cadence', None)
        try:
            result['cadence'] = cadence.snapshot(now_ns) if cadence is not None else unavailable_capture_cadence()
        except Exception:
            result['cadence'] = unavailable_capture_cadence()
        if hasattr(self, '_last_fresh_capture_ns'):
            fresh_age = None
            if isinstance(now_ns, int) and isinstance(self._last_fresh_capture_ns, int):
                fresh_age = round(max(0, now_ns - self._last_fresh_capture_ns) / 1_000_000, 3)
            outputs = max(0, int(getattr(self, '_output_count', 0) or 0))
            reused = max(0, int(getattr(self, '_reused_output_count', 0) or 0))
            result['freshness'] = {
                'freshCaptureCount': max(0, int(getattr(self, '_fresh_capture_count', 0) or 0)),
                'outputCount': outputs,
                'reusedOutputCount': reused,
                'reuseRatio': round(min(1.0, reused / outputs), 4) if outputs else None,
                'lastFreshCaptureAgeMs': fresh_age,
                'consecutiveReuseCount': max(0, int(getattr(self, '_reuse_count', 0) or 0)),
            }
        return result

    def resource_snapshot(self) -> dict:
        """Return bounded lifecycle counters for disconnect/reconnect audits."""
        executor = getattr(self, "_process_executor", None)
        owner = getattr(self, '_capture_resource_owner', None)
        close_state = owner.snapshot()['state'] if owner is not None else 'unknown'
        return {
            "captureRunning": bool(getattr(self, "_capture_running", False)),
            "captureThreadAlive": bool(
                getattr(getattr(self, "_capture_thread", None), "is_alive", lambda: False)()
            ),
            "captureSeq": int(getattr(self, "_capture_seq", 0) or 0),
            "targetGeneration": int(getattr(self, "_target_generation", 0) or 0),
            "pendingInputIds": len(getattr(self, "_pending_input_ids", ()) or ()),
            "captureCloseState": close_state,
            "captureShutdownJoin": getattr(self, '_capture_shutdown_join', 'not-requested'),
            # Both executor fields mean shutdown requested, never released.
            "executorShutdown": bool(getattr(executor, "_shutdown", False)),
            "executorShutdownRequested": bool(getattr(self, '_executor_shutdown_requested', False)
                or getattr(executor, '_shutdown', False)),
        }

    async def next_timestamp(self):
        return self._frame_clock.next_timestamp()

    async def _wait_while_suspended(self):
        """Return only intentional pause wait, on the recv duration clock."""
        if not self._suspended:
            return 0.0
        started = time.perf_counter()
        while self._suspended and self._capture_running:
            await asyncio.sleep(0.05)
        return time.perf_counter() - started

    async def recv(self):
        loop = asyncio.get_event_loop()
        recv_start = time.perf_counter()
        sleep_time = 0.0

        # Suspended: block until resumed/stop. Do not return blank frames that
        # would still be encoded and inflate RTP while media is paused.
        pause_wait = await self._wait_while_suspended()
        if not self._capture_running:
            raise MediaStreamError

        # Frame-rate control
        now = time.monotonic()
        elapsed = now - self._last_frame_time
        if elapsed < self._frame_interval:
            sleep_time = self._frame_interval - elapsed
            await asyncio.sleep(sleep_time)
        # Re-check after pacing sleep: suspension may have started mid-wait.
        if self._suspended:
            pause_wait += await self._wait_while_suspended()
            if not self._capture_running:
                raise MediaStreamError
        self._last_frame_time = time.monotonic()

        # Zero-wait: grab latest capture from background thread
        with self._capture_lock:
            if self._suspended:
                screenshot = None
                seq = self._capture_seq
            else:
                screenshot = self._capture_buffer
                seq = self._capture_seq
                self._capture_buffer = None
            selected_grab_bounds = self._capture_bounds_ns.get(seq)
        selected_host = getattr(self, "_host_ref", None)
        selected_scope = selected_host._input_observation_scope() if hasattr(selected_host, "_input_observation_scope") else None

        capture_wait = 0.0  # never block — capture runs independently

        if self._suspended:
            while self._suspended and self._capture_running:
                await asyncio.sleep(0.05)
            # After resume, fall through to capture a fresh frame on next loop.
            return await self.recv()

        fresh = screenshot is not None and seq != self._last_consumed_seq
        if fresh:
            self._last_consumed_seq = seq
        with self._target_lock:
            max_width = self._max_width
            max_height = self._max_height
            target_generation = self._target_generation
        capture_generation = self._capture_generation
        fallback_img = (
            self._last_img
            if getattr(self, "_last_img_target_generation", -1) == target_generation
            else None
        )
        # Cache pixels and their source identity are selected together before
        # awaiting the worker. A failed new capture may return these old pixels.
        fallback_capture = getattr(self, "_last_img_capture", (0, None)) if fallback_img is not None else (0, None)
        selected_at_ns = time.monotonic_ns()
        queued_at = selected_at_ns
        try:
            frame, cached_img, reused, worker_timing = await loop.run_in_executor(
                self._process_executor,
                self._build_video_frame,
                screenshot if fresh else None,
                fallback_img,
                fresh,
                max_width,
                max_height,
                queued_at,
            )
            self._output_count = int(getattr(self, '_output_count', 0) or 0) + 1
            if reused:
                self._reused_output_count = int(getattr(self, '_reused_output_count', 0) or 0) + 1
        except RuntimeError:
            # shutdown(wait=False) may win before a new executor task is submitted.
            if not self._capture_running:
                raise MediaStreamError
            raise

        # The executor is allowed to finish its current operation after a state
        # change, but its product must never cross the old capture/profile epoch.
        if (
            not self._capture_running
            or self._suspended
            or capture_generation != self._capture_generation
            or target_generation != self._target_generation
        ):
            if not self._capture_running:
                raise MediaStreamError
            return await self.recv()

        if cached_img is not None:
            self._last_img = cached_img
            self._last_img_shape = cached_img.shape[:2]
            self._last_img_target_generation = target_generation
            self._last_img_capture = (seq, selected_grab_bounds)
            self._reuse_count = 0
        elif reused:
            self._reuse_count += 1
            self._total_reuse += 1
        fresh_output = cached_img is not None and fresh and not reused
        if fresh_output:
            output_capture_seq, output_grab_bounds = seq, selected_grab_bounds
        elif worker_timing["source"] == "cache":
            output_capture_seq, output_grab_bounds = fallback_capture
        else:
            # Blank frames carry no capture evidence, including when they were
            # built after a failed fresh capture or an invalid cached image.
            output_capture_seq, output_grab_bounds = 0, None

        trace_context = getattr(self, "_frame_trace_context", None)
        # aiortc encodes the prior recv result before asking this track for the
        # next one. Cut before registering this output, so every completed
        # encoder stage stays with its own registered output window.
        if trace_context is not None and time.monotonic() - self.last_time >= 5:
            logger.info("WRD_FRAME_TRACE_SUMMARY %s", json.dumps(
                self._frame_trace_summary(trace_context),
                separators=(",", ":"), sort_keys=True,
            ))

        pts, time_base = await self.next_timestamp()
        frame.pts = pts
        frame.time_base = time_base
        if trace_context is not None:
            encoder_timestamp = int(round(float(pts * time_base * 90_000))) & 0xFFFFFFFF
            trace_key = trace_context.key(output_capture_seq, encoder_timestamp)
            self._record_output_trace(
                trace_context, trace_key, pts, output_grab_bounds, selected_at_ns, worker_timing,
                fresh=fresh_output, reused=reused,
            )
            self._send_frame_trace_batch()
        if fresh_output and selected_scope is not None and selected_grab_bounds is not None:
            try:
                key = FrameKey(selected_scope[0], selected_scope[1], "video", seq,
                               int(round(float(pts * time_base * 90_000))) & 0xffffffff)
                selected_host._input_frame_causality.reserve_for_capture(
                    key, capture_started_ns=selected_grab_bounds[0], reused=reused or not fresh,
                    scope=selected_scope)
            except Exception:
                pass  # observation must never interrupt capture
        convert_time = worker_timing["construct"]
        # Pacing is active recv work; intentional pause wait has its own label.
        total_time = max(0.0, time.perf_counter() - recv_start - pause_wait)

        self._timing_totals["sleep"] += sleep_time
        self._timing_totals["pause_wait"] = self._timing_totals.get("pause_wait", 0.0) + pause_wait
        self._timing_totals["capture_wait"] += capture_wait
        self._timing_totals["convert"] += convert_time
        self._timing_totals["total"] += total_time
        self._timing_count += 1

        self.frame_count += 1
        current_time = time.monotonic()
        if current_time - self.last_time >= 5:
            interval_reuse = self._total_reuse
            interval_frames = self.frame_count
            fps = interval_frames / (current_time - self.last_time)
            if self._timing_count:
                avg = {
                    key: value / self._timing_count * 1000
                    for key, value in self._timing_totals.items()
                }
                logger.info(
                    "CAPTURE_STATS fps=%.1f frames=%d avg_ms sleep=%.1f pause_wait=%.1f capture_wait=%.1f convert=%.1f recv_total=%.1f frame=%dx%d reuse=%d",
                    fps,
                    interval_frames,
                    avg["sleep"],
                    avg["pause_wait"],
                    avg["capture_wait"],
                    avg["convert"],
                    avg["total"],
                    frame.width,
                    frame.height,
                    interval_reuse,
                )
                for key in self._timing_totals:
                    self._timing_totals[key] = 0.0
                self._timing_count = 0
            else:
                logger.info(f"FPS: {fps:.1f} ({self.frame_count} frames)")
            self.frame_count = 0
            self.last_time = current_time
            self._total_reuse = 0
            # Send capture stats to viewer via DataChannel for FPS/latency display
            if not hasattr(self, "_diagnostic_admission"):
                self._diagnostic_admission = DiagnosticAdmission()
            diagnostic_admission = self._diagnostic_admission.snapshot()
            self._send_disposable_diagnostic({
                "type": "capture_stats",
                "fps": round(fps, 1),
                "width": frame.width,
                "height": frame.height,
                "reuse": interval_reuse,
                "frames": interval_frames,
                "diagnosticAdmission": diagnostic_admission,
            })
            logger.info("DC_DIAGNOSTIC_ADMISSION %s", self._diagnostic_admission.snapshot())

        if self._should_send_frame_timing():
            self._send_frame_timing(
                capture_prepare_ms=worker_timing["prepare"] * 1000,
                frame_convert_ms=convert_time * 1000,
                imgproc_queue_ms=worker_timing["queue"] * 1000,
                imgproc_build_ms=worker_timing["build"] * 1000,
            )

        return frame

    def _should_send_frame_timing(self):
        with self._pending_input_lock:
            input_pending = bool(self._pending_input_ids or self._pending_input_data)
        if input_pending:
            now_ns = time.monotonic_ns()
            if now_ns - getattr(self, "_last_frame_timing_send_ns", 0) < 100_000_000:
                self._frame_timing_sample_seq += 1
                return False
        # Idle timing is diagnostic context, not a media clock. Two samples
        # per second are enough to detect stage drift while leaving headroom
        # for input-associated rows on the same disposable DataChannel.
        sample_idle_timing = (self._frame_timing_sample_seq % 10) == 0
        self._frame_timing_sample_seq += 1
        return input_pending or sample_idle_timing

    def _send_disposable_diagnostic(self, payload):
        # One event-loop turn: no await, retries, retained payloads or fallback.
        if not hasattr(self, "_diagnostic_admission"):
            self._diagnostic_admission = DiagnosticAdmission()
        host = getattr(self, "_host_ref", None)
        try:
            dc = host.get_input_datachannel() if host is not None else None
        except Exception:
            dc = None
        return self._diagnostic_admission.send(host, dc, payload)

    def _send_frame_timing(self, *, capture_prepare_ms, frame_convert_ms, imgproc_queue_ms=None, imgproc_build_ms=None):
        with self._pending_input_lock:
            input_ids = list(self._pending_input_ids)
            self._pending_input_ids.clear()
            input_data_list = list(self._pending_input_data)
            self._pending_input_data.clear()

        timing = {
            "type": "frame_timing",
            "schemaVersion": 2,
            "frameId": self._timing_seq,
            "timings": {
                "capturePrepareMs": round(float(capture_prepare_ms), 3),
                "frameConvertMs": round(float(frame_convert_ms), 3),
                "imgprocQueueMs": None if imgproc_queue_ms is None else round(float(imgproc_queue_ms), 3),
                "imgprocBuildMs": None if imgproc_build_ms is None else round(float(imgproc_build_ms), 3),
                "encoderMs": None,
                "rtpSendMs": None,
                "endToEndVideoMs": None,
            },
        }
        if input_ids:
            timing["inputIds"] = input_ids
        if input_data_list:
            timing["inputs"] = input_data_list

        self._timing_seq += 1
        # Input-associated timing is diagnostic-only. Keep a bounded cadence
        # so a burst of accepted inputs cannot continuously contend with the
        # control channel while still exporting every fifth idle sample.
        self._last_frame_timing_send_ns = time.monotonic_ns()
        if not self._send_disposable_diagnostic(timing):
            self._diagnostic_admission.note_legacy_drop(len(input_ids), len(input_data_list))

    def _send_frame_trace_batch(self):
        """Best-effort bounded diagnostics; media never waits for this channel.

        Detailed trace is a maintenance-only path and shares the input
        DataChannel with frame timing.  Sending 64 rows every 100ms can fill
        the channel before the browser drains it, which then drops both trace
        and ordinary timing evidence.  A 250ms/6-row envelope stays below the
        disposable admission budget while still covering a 20fps stream.
        """
        context = getattr(self, "_frame_trace_context", None)
        if context is None:
            return
        now_ns = time.monotonic_ns()
        if now_ns - self._last_trace_send_ns < 250_000_000:
            return
        self._last_trace_send_ns = now_ns
        batch = context.registry.take_frame_trace_batch(limit=6)
        loss_batch = context.registry.take_loss_lab_trace_batch(limit=64)
        batch["droppedTraceCount"] = context.registry.snapshot()["droppedTraceCount"]
        if batch["traces"] and not self._send_disposable_diagnostic(batch):
            context.registry.note_dropped_trace(len(batch["traces"]))
        if loss_batch["events"] or loss_batch["droppedEventCount"]:
            if not self._send_disposable_diagnostic(loss_batch):
                # take_loss_lab_trace_batch drains its count; return it exactly once.
                context.registry.note_dropped_loss_lab_events(
                    len(loss_batch["events"]) + loss_batch["droppedEventCount"])

    def _frame_trace_summary(self, context):
        """Return one bounded five-second evidence window without cross-clock math."""
        with self._trace_interval_lock:
            interval = dict(self._trace_interval)
            self._trace_interval = {
                "captures": 0,
                "outputs": 0,
                "outputsWithCapture": 0,
                "reusedOutputs": 0,
                "cpuStartedNs": time.process_time_ns(),
            }
            metrics = context.metrics.snapshot(reset=True)
            traces = context.registry.snapshot(reset=True)
        outputs = int(interval.get("outputs", 0) or 0)
        stage_coverage = {
            name: (
                round(stage["count"] / outputs, 3)
                if outputs and stage["count"] else None
            )
            for name, stage in metrics["stages"].items()
        }
        source_to_wire = traces["sourceToWireCoverage"]
        alignment_state = "OBSERVED" if source_to_wire == 1.0 and not traces["alignmentFailureCount"] else "UNALIGNED"
        summary = {
            "counts": {
                "captures": int(interval.get("captures", 0) or 0),
                "outputs": outputs,
                "outputsWithCapture": int(interval.get("outputsWithCapture", 0) or 0),
                "reusedOutputs": int(interval.get("reusedOutputs", 0) or 0),
            },
            "cpu": {
                "processCpuMs": round(
                    max(0, time.process_time_ns() - int(interval.get("cpuStartedNs", time.process_time_ns()))) / 1_000_000,
                    3,
                ),
            },
            "coverage": {
                "sourceToWire": source_to_wire,
                "outputWithCapture": round(interval.get("outputsWithCapture", 0) / outputs, 3) if outputs else None,
                "stages": stage_coverage,
            },
            "alignmentState": alignment_state,
            "stages": metrics,
            "traces": traces,
            "observer": _rtp_frame_observer.snapshot() if globals().get("_rtp_frame_observer") is not None else {"enabled": False},
        }
        return summary

    def _increment_trace_interval(self, **increments):
        """Serialize capture-thread and recv-thread evidence counters."""
        with self._trace_interval_lock:
            for name, value in increments.items():
                if value:
                    self._trace_interval[name] += int(value)

    def _record_output_trace(self, context, trace_key, frame_pts, grab_bounds, selected_at_ns,
                             worker_timing, *, fresh, reused):
        """Keep one registered output and its same-recv stage evidence in one window."""
        with self._trace_interval_lock:
            if context.registry.register_capture(trace_key, frame_pts):
                if grab_bounds is not None:
                    context.metrics.record(trace_key, "grab", grab_bounds[0], grab_bounds[1])
                    context.metrics.record(trace_key, "age_at_recv", grab_bounds[1], selected_at_ns)
                context.metrics.record(trace_key, "worker_queue", worker_timing["queued_ns"], worker_timing["started_ns"])
                context.metrics.record(trace_key, "prepare", worker_timing["started_ns"], worker_timing["prepared_ns"])
                context.metrics.record(trace_key, "convert", worker_timing["prepared_ns"], worker_timing["finished_ns"])
                context.metrics.record(trace_key, "build", worker_timing["started_ns"], worker_timing["finished_ns"])
            self._increment_trace_interval_unlocked(
                outputs=1,
                outputsWithCapture=1 if fresh else 0,
                reusedOutputs=1 if reused else 0,
            )

    def _increment_trace_interval_unlocked(self, **increments):
        for name, value in increments.items():
            if value:
                self._trace_interval[name] += int(value)

    def _build_video_frame(self, screenshot, fallback_img, fresh, max_width, max_height, queued_at):
        """Process one capture and build one independent PyAV frame in imgproc.

        PTS remains an asyncio-loop responsibility: aiortc may consume or mutate a
        frame, so the worker never retains a VideoFrame between calls.
        """
        started_ns = time.monotonic_ns()
        cached_img = None
        reused = False
        source = "blank"
        try:
            if fresh:
                img = self._process_screenshot(screenshot, max_width, max_height)
                if not isinstance(img, np.ndarray) or img.ndim != 3 or img.shape[2] < 3:
                    raise ValueError("invalid processed screenshot")
                source = "capture"
            elif isinstance(fallback_img, np.ndarray):
                # Keep the ndarray cache; copy only for this independently-owned frame.
                img = fallback_img.copy()
                reused = True
                source = "cache"
            else:
                img = np.zeros((max_height, max_width, 4), dtype=np.uint8)
        except Exception as exc:
            logger.error("Frame processing failed: %s", exc)
            reused = True
            if isinstance(fallback_img, np.ndarray):
                img = fallback_img.copy()
                source = "cache"
            else:
                img = np.zeros((max_height, max_width, 4), dtype=np.uint8)
        prepared_ns = time.monotonic_ns()
        try:
            frame = self._video_frame_from_image(img)
            if fresh and not reused:
                cached_img = img
        except Exception as exc:
            logger.error("Frame conversion failed: %s", exc)
            cached_img = None
            reused = True
            try:
                if isinstance(fallback_img, np.ndarray):
                    frame = self._video_frame_from_image(fallback_img.copy())
                    source = "cache"
                else:
                    raise ValueError("no valid cached frame")
            except Exception:
                frame = self._video_frame_from_image(
                    np.zeros((max_height, max_width, 4), dtype=np.uint8)
                )
                source = "blank"
        finished_ns = time.monotonic_ns()
        return frame, cached_img, reused, {
            "source": source,
            "queue": max(0.0, started_ns - queued_at) / 1_000_000_000,
            "prepare": max(0.0, prepared_ns - started_ns) / 1_000_000_000,
            "construct": max(0.0, finished_ns - prepared_ns) / 1_000_000_000,
            "build": max(0.0, finished_ns - started_ns) / 1_000_000_000,
            "queued_ns": queued_at,
            "started_ns": started_ns,
            "prepared_ns": prepared_ns,
            "finished_ns": finished_ns,
        }

    @staticmethod
    def _video_frame_from_image(img):
        if not isinstance(img, np.ndarray) or img.ndim != 3 or img.shape[2] < 3:
            raise ValueError("invalid frame image")
        if img.shape[2] == 4:
            return av.VideoFrame.from_ndarray(img, format="bgra")
        bgr = np.ascontiguousarray(img[:, :, :3], dtype=np.uint8)
        return av.VideoFrame.from_ndarray(bgr[:, :, ::-1], format="rgb24")

    def _release_input_frame_reservations(self):
        host = getattr(self, "_host_ref", None)
        if host is not None and getattr(host, "screen_track", None) is self:
            causality = getattr(host, "_input_frame_causality", None)
            if causality is not None: causality.release_all()

    def set_max_resolution(self, width, height):
        ABSOLUTE_MAX_WIDTH = 1920
        ABSOLUTE_MAX_HEIGHT = 1080
        width = max(320, min(int(width), self.monitor["width"], ABSOLUTE_MAX_WIDTH))
        height = max(180, min(int(height), self.monitor["height"], ABSOLUTE_MAX_HEIGHT))
        # This epoch fences image dimensions, not pacing or bitrate updates.
        with self._target_lock:
            changed = (width, height) != (self._max_width, self._max_height)
            if changed:
                self._max_width = width
                self._max_height = height
                self._target_generation += 1
        if changed:
            self._release_input_frame_reservations()
        logger.info("Screen stream max resolution set to %sx%s (requested capped at %sx%s, monitor=%sx%s)",
                    width, height, ABSOLUTE_MAX_WIDTH, ABSOLUTE_MAX_HEIGHT,
                    self.monitor["width"], self.monitor["height"])
        return {"sizeChanged": changed, "width": width, "height": height}

    def set_target_fps(self, target_fps):
        target_fps = max(5, min(int(target_fps), 30))
        with self._target_lock:
            if target_fps == self._target_fps:
                return
            self._target_fps = target_fps
            self._frame_interval = 1.0 / target_fps
        logger.info("Screen stream target FPS set to %s", target_fps)

    @staticmethod
    def capture_fps_for_target(target_fps, *, capture_strategy=None):
        """Preserve legacy 2x headroom until selected-relay paint evidence exists."""
        if capture_strategy is not None:
            if not isinstance(capture_strategy, CaptureExperiment):
                raise TypeError("capture_strategy must be a CaptureExperiment or None")
            return capture_strategy.capture_fps_for_target(target_fps)
        target_fps = max(1, int(target_fps))
        return min(60, max(target_fps * 2, target_fps + 5))

    def apply_media_profile(self, profile):
        prev_w = getattr(self, "_max_width", None)
        prev_h = getattr(self, "_max_height", None)
        next_w = int(profile.get("width") or prev_w or 1280)
        next_h = int(profile.get("height") or prev_h or 720)
        result = self.set_max_resolution(next_w, next_h)
        self.set_target_fps(profile["target_fps"])
        return result

    def _scale_image_array(self, img, max_width=None, max_height=None):
        if max_width is None or max_height is None:
            with self._target_lock:
                max_width = self._max_width
                max_height = self._max_height

        height, width = img.shape[:2]
        if width <= max_width and height <= max_height:
            return img

        scale = min(max_width / width, max_height / height)
        scaled_width = max(2, int(width * scale) // 2 * 2)
        scaled_height = max(2, int(height * scale) // 2 * 2)

        if HAS_CV2:
            return cv2.resize(img, (scaled_width, scaled_height), interpolation=cv2.INTER_LINEAR)

        # Fallback: PIL with BOX filter (faster than BILINEAR, good for screen content)
        if not getattr(self, '_pil_fallback_logged', False):
            logger.warning("cv2 not available, using PIL BOX for image scaling (slower)")
            self._pil_fallback_logged = True
        pil_img = Image.fromarray(img)
        pil_img = pil_img.resize((scaled_width, scaled_height), Image.BOX)
        return np.array(pil_img)

    def _process_screenshot(self, screenshot, max_width=None, max_height=None):
        """Run numpy conversion + resize (may be called from thread).
        Uses zero-copy np.frombuffer on the raw bytearray for speed."""
        t0 = time.perf_counter()
        img = np.frombuffer(screenshot.raw, dtype=np.uint8).reshape(
            screenshot.height, screenshot.width, 4
        )
        t1 = time.perf_counter()
        result = self._scale_image_array(img, max_width=max_width, max_height=max_height)
        t2 = time.perf_counter()
        elapsed = (t2 - t0) * 1000
        count = getattr(self, '_ps_count', 0) + 1
        self._ps_count = count
        if count <= 3 or elapsed > 50:
            logger.info("_process_screenshot[%d]: total=%.1fms frombuffer=%.1fms resize=%.1fms size=%dx%d",
                        count, elapsed, (t1 - t0) * 1000, (t2 - t1) * 1000,
                        screenshot.width, screenshot.height)
        return result


class WebRemoteHost:
    def __init__(self):
        self._policy_selection = self._create_policy_selection()
        self._h264_policy_version = self._policy_selection.policy_id
        self._h264_policy_provider = H264SessionPolicyProvider(resolver=self._policy_selection.resolver)
        self._input_frame_causality = InputFrameCausality()
        self._frame_trace_detail_enabled = detailed_frame_trace_enabled()
        self._lab_loss_trace_enabled = os.environ.get("WRD_LAB_LOSS_TRACE") == "1" and os.environ.get("WRD_LAB_HOST_ENTRY") == "1"
        self._frame_trace_registry = FrameTraceRegistry(lab_loss_trace=self._lab_loss_trace_enabled) if self._frame_trace_detail_enabled else None
        self._stage_metrics = StageMetrics(registry=self._frame_trace_registry) if self._frame_trace_detail_enabled else None
        self._frame_trace_context = None
        self.sio = None
        self.pc = None
        self.token = None
        self.screen_track = None
        self.video_sender = None
        self.media_sender = MediaSenderAdapter()
        self.current_viewer_id = None
        self.pending_candidates = []
        self.input_handler = InputHandler()
        self.input_handler.start()
        self.input_adapter = InputAdapter(self.input_handler)
        self.capture_adapter = None
        self.overlay = OverlayNotifier()
        self.relay_streamer = None
        self.lifecycle_coordinator = LifecycleCoordinator(
            close_peer=lambda: self._close_peer_connection(reason="host-stop", reset_offer_state=True),
            stop_relay=lambda: self.relay_streamer.stop() if self.relay_streamer else _noop_async(),
            disconnect=lambda: self.sio.disconnect() if self.sio and self.sio.connected else _noop_async(),
            stop_overlay=self.overlay.stop,
        )
        self._input_datachannel = None
        self._input_datachannel_owner = None
        self._input_move_datachannel = None
        self._active_input_binding = None
        self._connection_generation = 0
        self._authority_revision = 0
        self._control_operation = None
        self._authority_input_lock = asyncio.Lock()
        self._signal_ready = False
        self._signal_generation = 0
        self._signal_authenticated_generation = None
        self._input_lifecycle_tasks = set()
        self._control_transition_lock = asyncio.Lock()
        self._offer_lock = asyncio.Lock()
        self._media_activity_lock = asyncio.Lock()
        self._offer_epoch = 0
        self._reconnecting = False
        self._last_diag_network = None
        self._stall_decoder_refresh_armed = False
        self._stall_decoder_refresh_at = 0.0
        self.media_profile = dict(MEDIA_PROFILE_DEFAULT)
        # User-owned presentation size (resolution-change / adaptive size). Quality Lock
        # ignores media-profile size when adaptiveResolution is false.
        self._user_resolution = {
            "width": MEDIA_PROFILE_DEFAULT["width"],
            "height": MEDIA_PROFILE_DEFAULT["height"],
        }
        self._last_keyframe_request_at = 0.0
        self._keyframe_recovery_state = {}
        self._stall_sample_count = 0
        self._input_event_count = 0
        self._last_input_at_monotonic = None
        # Per-offer media demand binding: generation is monotonic per attempt.
        self._media_activity_binding = None
        self._media_activity_suspended = False
        self._session_turn_server_id = None
        # Media policy application is session scoped.  The coordinator only
        # admits identities; the encoder remains the authority for the honest
        # ``applied`` result and next-frame reopen.
        self._media_apply_coordinator = MediaApplyCoordinator()
        self._media_apply_last_decision = None
        # Local-only offline authority. No qualifying joint matrix is installed;
        # no Socket/DC handler may populate these fields.
        self._adaptive_qualification_context = None
        self._adaptive_local_qualification = None
        self._media_profile_sequence = 0

    def _create_policy_selection(self):
        """The only production selection path: its parser remains fail-closed."""
        return PolicySelection(
            policy_id=policy_version_from_environment(),
            resolver=resolve_h264_policy,
            manifest_digest=None,
        )

    def _frame_trace_context_for_policy(self, policy):
        if not self._frame_trace_detail_enabled or self._frame_trace_registry is None or self._stage_metrics is None:
            return None
        return SenderFrameTraceContext(
            registry=self._frame_trace_registry,
            metrics=self._stage_metrics,
            attempt_id=str(getattr(policy, "connection_attempt_id", "legacy-local")),
            generation=int(getattr(policy, "generation", 0) or 0),
            stream_id="video",
            policy_digest=str(getattr(policy, "policy_id", "") or ""),
        )

    def _create_screen_track(self, frame_trace_context=None):
        """Create a bounded Relay capture pipeline.

        Capturing twice as fast as the negotiated media rate wasted work while
        the encoder was CPU-bound. The current 1x strategy requests one capture
        per negotiated output interval; it adds no extra capture headroom.
        """
        return ScreenCaptureTrack(target_fps=self.media_profile["target_fps"],
                                  max_width=self.media_profile["width"], max_height=self.media_profile["height"],
                                  frame_trace_context=self._frame_trace_context if frame_trace_context is None else frame_trace_context,
                                  capture_strategy=CaptureExperiment(1.0, 1))

    async def authenticate(self):
        try:
            loop = asyncio.get_event_loop()
            verify_tls = should_verify_tls(SERVER_URL)
            def post_login():
                session = requests.Session()
                session.trust_env = False
                return session.post(
                    f"{SERVER_URL}/api/auth/login/host",
                    json={"secret": HOST_SHARED_SECRET},
                    headers={"Connection": "close"},
                    verify=verify_tls,
                    timeout=10,
                )

            response = await loop.run_in_executor(None, post_login)
            response.raise_for_status()
            body = response.json()
            if body.get('role') != 'host':
                raise RuntimeError('unexpected login role')
            self.token = body['token']
            logger.info("Authenticated as host")
            return True
        except Exception as e:
            logger.error(f"Auth failed: {e}")
            return False

    def _build_socket_client(self):
        sio = socketio.AsyncClient(reconnection=False, ssl_verify=should_verify_tls(SERVER_URL))
        def register(event, handler):
            async def current_client(*args):
                if self.sio is not sio:
                    return {"status": "rejected"}
                result = handler(*args)
                return await result if inspect.isawaitable(result) else result
            sio.on(event, current_client)
        register('connected', self.on_connected)
        register('offer', self.on_offer)
        register('host-status', self.on_host_status)
        register('disconnect', self.on_disconnect)
        # Socket.IO invokes this synchronous callback without retaining one
        # waiting coroutine per message; on_input performs admission immediately.
        def admit_current_input(data):
            if self.sio is sio:
                self.on_input(data)
        sio.on('input', admit_current_input)
        register('control-transition', self.on_control_transition)
        register('viewer-session-rebind', self.on_viewer_session_rebind)
        register('ice-candidate', self.on_ice_candidate)
        register('diagnostic', self.on_diagnostic)
        register('viewer-status', self.on_viewer_status)
        register('viewer-stats', self.on_viewer_stats)
        register('resolution-change', self.on_resolution_change)
        register('media-profile-change', self.on_media_profile_change)
        register('request-keyframe', self.on_request_keyframe)
        register('media-activity-change', self.on_media_activity_change)
        register('relay-stream-control', self.on_relay_stream_control)
        register('connection-attempt-bind', self.on_connection_attempt_bind)
        register('relay-frame-ack', self.on_relay_frame_ack)
        return sio

    async def connect(self):
        try:
            if self.sio and self.sio.connected:
                return True
            if self.sio is None:
                self.sio = self._build_socket_client()
                self.relay_streamer = TunnelRelayStreamer(self.sio)

            await self.sio.connect(
                SERVER_URL,
                auth={"token": self.token, "role": "host", "inputProtocolVersion": 2},
            )
            logger.info("Connected to signaling server")
            try:
                capability = self._host_turn_capability() if hasattr(self, "_host_turn_capability") else get_host_turn_capability()
                capability["inputFrameCorrelationVersion"] = 1 if (globals().get("_rtp_observer_ready", False) and getattr(globals().get("_rtp_frame_observer"), "enabled", False)) else None
                await self.sio.emit("host-capabilities", capability)
                logger.info(
                    "Host capabilities reported turnReady=%s multi=%s default=%s fingerprint=%s ids=%s",
                    capability.get("turnReady"),
                    capability.get("supportsMultiTurn"),
                    capability.get("defaultTurnServerId") or "-",
                    (capability.get("turnFingerprint") or "")[:12] or "-",
                    ",".join(capability.get("turnServerIds") or []) or "-",
                )
            except Exception as cap_err:
                logger.warning("Failed to report host capabilities: %s", cap_err)
            return True
        except Exception as e:
            logger.error(f"Connection failed: {e}")
            return False

    @staticmethod
    def _input_is_keepalive(data):
        return isinstance(data, dict) and data.get("type") == "dc_keepalive"

    @staticmethod
    def _input_coordinate_is_valid(value):
        return (
            value is None
            or (
                isinstance(value, (int, float))
                and value == value
                and 0 <= value <= 1
            )
        )

    @staticmethod
    def _input_result_status(result, *, default="applied"):
        if not isinstance(result, dict):
            return "execution-failed"
        status = result.get("status")
        if status in V2_INPUT_ACK_STATUSES or status == "unordered":
            return status
        if result.get("dropped"):
            return "rejected"
        return default

    @staticmethod
    def _wire_execute_ms(result, fallback=None):
        if isinstance(result, dict):
            receive_time = result.get("receiveTime")
            execute_time = result.get("executeTime")
            if isinstance(receive_time, (int, float)) and isinstance(execute_time, (int, float)):
                duration = (execute_time - receive_time) * 1000
                if duration == duration and duration >= 0 and duration < float("inf"):
                    return duration
        return fallback

    def _emit_input_observation(
        self,
        event,
        data,
        *,
        status=None,
        reason=None,
        applied_seq=None,
        local_execute_ms=None,
        ack_accepted=None,
        admission_wait_ms=None,
    ):
        """Emit bounded input metadata and aggregate move/wheel observations."""
        high_frequency = (
            isinstance(data, dict)
            and data.get("type") == "mouse"
            and isinstance(data.get("action"), str)
            and data.get("action") in {"move", "wheel"}
        )
        correlation = input_event_correlation(data)
        if high_frequency:
            # Move/wheel traffic is count-only: do not inspect payload or input
            # IDs before aggregation, so this path never computes a hash.
            summary = summarize_high_frequency_input_event(data, status=status)
        else:
            summary_data = data if isinstance(data, dict) else {}
            if isinstance(data, dict) and isinstance(data.get("inputIds"), (list, tuple)):
                # A result may be the only owner of ids after adapter normalization;
                # summarize those ids without ever putting them into the log payload.
                summary_data = dict(data)
            summary = summarize_input_event(
                summary_data,
                status=status,
                reason=reason,
                applied_seq=applied_seq,
                local_execute_ms=local_execute_ms,
                ack_accepted=ack_accepted,
                admission_wait_ms=admission_wait_ms,
            )
            if event != "host_input_received":
                summary.pop("hostAdmissionWaitMs", None)
        if summary["inputType"] == "mouse" and summary["action"] in {"move", "wheel"}:
            aggregates = getattr(self, "_input_observation_aggregates", None)
            if aggregates is None:
                aggregates = self._input_observation_aggregates = {}
            key = ":".join((event, summary["inputType"], summary["action"], summary["status"]))
            item = aggregates.get(key)
            if item is None:
                if len(aggregates) >= 32:
                    aggregates.pop(next(iter(aggregates)))
                item = {"count": 0, "summary": summary}
                aggregates[key] = item
            item["count"] += 1
            # Move/wheel telemetry is intentionally aggregated to keep the
            # diagnostic log bounded under a busy pointer stream.
            if item["count"] % 100:
                return False
            aggregate_meta = dict(summary)
            aggregate_meta.update({"count": item["count"], "aggregated": True})
            emit_host_event(
                logger,
                event="host_input_aggregate",
                message="High-frequency input aggregated",
                correlation=correlation,
                meta=aggregate_meta,
            )
            return True
        emit_host_event(
            logger,
            event=event,
            message={
                "host_input_received": "Remote input received",
                "host_input_rejected": "Remote input rejected",
                "host_input_result": "Remote input result",
                "host_input_ack_sent": "Remote input ACK enqueue result",
            }.get(event, "Remote input observed"),
            correlation=correlation,
            meta=summary,
        )
        return True

    def _get_input_admission(self):
        queue = getattr(self, '_input_admission', None)
        if queue is None:
            queue = self._input_admission = InputAdmissionQueue(self._execute_input, self._authority_matches)
        return queue

    def on_input(self, data):
        """Synchronous admission, before retaining payload or creating work."""
        if not isinstance(data, dict) or 'controlledScene' in data or data.get('type') == 'dc_keepalive':
            return completed_future(AdmissionResult('cancelled', None))
        # Do not stamp inactive/foreign input with the authority currently
        # being established. In particular, a reset-to-bind gap has no owner.
        binding = getattr(self, '_active_input_binding', None)
        stale_safety_release = False
        if binding is None and hasattr(self, '_active_input_binding'):
            return completed_future(AdmissionResult('cancelled', None))
        if data.get('schemaVersion') == 2:
            lease_ok = isinstance(binding, dict) and all(
                data.get(field) == binding.get(field) for field in ('viewerId', 'leaseId', 'leaseEpoch'))
            if lease_ok and isinstance(binding.get('connectionAttemptId'), str):
                supplied_attempt = data.get('connectionAttemptId')
                if supplied_attempt is not None and supplied_attempt != binding.get('connectionAttemptId'):
                    self._emit_input_observation('host_input_rejected', data,
                                                 status='stale-lease', reason='stale-attempt')
                    return completed_future(AdmissionResult('cancelled', None))
                if supplied_attempt is None:
                    # Older Viewer builds did not carry the attempt in the wire
                    # envelope. Stamp the current Host authority before queueing
                    # so ACK and Host observations remain attributable.
                    data = dict(data)
                    data['connectionAttemptId'] = binding['connectionAttemptId']
            if not lease_ok:
                # Retain the existing same-viewer safety release, but it must
                # never change admission state when a transition/overload blocks it.
                stale_safety_release = (isinstance(binding, dict)
                    and data.get('viewerId') == binding.get('viewerId')
                    and data.get('type') == 'mouse' and data.get('action') in ('up', 'reset'))
                if not stale_safety_release:
                    self._emit_input_observation('host_input_rejected', data,
                                                 status='stale-lease', reason='stale-lease')
                    return completed_future(AdmissionResult('cancelled', None))
        elif (data.get('viewerId') and getattr(self, 'current_viewer_id', None)
              and data['viewerId'] != self.current_viewer_id):
            self._emit_input_observation('host_input_rejected', data,
                                         status='stale-lease', reason='stale-lease')
            return completed_future(AdmissionResult('cancelled', None))
        authority = self._capture_authority()
        try:
            byte_count = len(json.dumps(data, separators=(',', ':'), ensure_ascii=False).encode('utf-8'))
        except (TypeError, ValueError):
            return completed_future(AdmissionResult('cancelled', None))
        queue = self._get_input_admission()
        if stale_safety_release:
            snapshot = queue.snapshot()
            if (snapshot['frozen'] or byte_count > 65536
                    or snapshot['pendingCount'] >= queue.max_pending
                    or snapshot['pendingBytes'] + byte_count > queue.max_pending_bytes):
                return completed_future(AdmissionResult('cancelled', None))
        future = queue.submit(data, authority=authority, byte_count=byte_count)
        if future.done() and future.result().outcome == 'resync-required':
            # One notification per frozen scope, not one task/ACK per rejected
            # message. The rejected payload is never retained by the queue.
            if (getattr(self, '_input_overload_authority', None) != authority
                    and (getattr(self, '_input_rejection_task', None) is None
                         or self._input_rejection_task.done())):
                self._input_overload_authority = authority
                notice = {key: data[key] for key in (
                    'schemaVersion', 'type', 'leaseEpoch', 'viewerId', 'transport', 'seq'
                ) if key in data and (type(data[key]) is int
                                      or isinstance(data[key], str) and len(data[key]) <= 128)}
                ids = data.get('inputIds')
                notice['inputIds'] = [v for v in ids[:64] if isinstance(v, str) and len(v) <= 128] if isinstance(ids, list) else []
                async def reject_once():
                    if self._authority_matches(authority):
                        await self._send_input_ack(notice, {'status': 'resync-required', 'inputIds': notice['inputIds']}, None)
                self._input_rejection_task = self._schedule_input_lifecycle(reject_once())
        return future

    async def _execute_input(self, data, authority):
        """Handle input commands from viewer while recording safe outcomes."""
        admission_wait_ms = None
        try:
            queued_ns = input_queued_ns.get()
            entered_ns = time.perf_counter_ns()
            if type(queued_ns) is int and type(entered_ns) is int and 0 <= queued_ns <= entered_ns:
                admission_wait_ms = (entered_ns - queued_ns) / 1_000_000
        except Exception:
            pass  # Optional timing cannot change admission, native work or ACKs.
        accepted = False
        result = None
        adapter_started = None
        try:
            if not isinstance(data, dict):
                self._emit_input_observation(
                    "host_input_rejected", {}, status="invalid-input", reason="invalid-envelope",
                )
                logger.warning("Ignoring input with invalid envelope type=%s", type(data).__name__)
                return
            # Controlled-scene metadata is a Lab Host server-side binding, not
            # part of the production Viewer input protocol.  Reject it before
            # any lease or adapter path can observe it.
            if "controlledScene" in data:
                logger.warning("Ignoring lab-only controlled scene input field")
                return

            input_type = data.get("type")
            action = data.get("action")
            # Keepalive is transport maintenance, not user input. Check it
            # before binding validation so stale wrappers stay silent too.
            if input_type == "dc_keepalive":
                return

            viewer_id = data.get("viewerId")
            is_v2 = data.get("schemaVersion") == 2
            if is_v2:
                binding = getattr(self, "_active_input_binding", None)
                lease_ok = (
                    isinstance(binding, dict)
                    and viewer_id == binding.get("viewerId")
                    and data.get("leaseId") == binding.get("leaseId")
                    and data.get("leaseEpoch") == binding.get("leaseEpoch")
                )
                if not lease_ok:
                    # Mouse up/reset are safety releases: honor them even on a
                    # stale/mismatched lease so a lost-up cannot keep Host dragging
                    # after rebind or mid-transition.
                    if input_type == "mouse" and action in ("up", "reset"):
                        self._emit_input_observation(
                            "host_input_rejected", data, status="stale-lease", reason="stale-lease",
                        )
                        logger.warning("Applying mouse safety release despite lease mismatch")
                        try:
                            input_adapter = getattr(self, "input_adapter", None) or self.input_handler
                            reset_desktop = getattr(input_adapter, "reset_desktop_writes", None)
                            if callable(reset_desktop):
                                await reset_desktop(reason="stale-lease-safety")
                            else:
                                input_adapter.release_all_mouse_buttons(reason="stale-lease-safety")
                        except Exception as exc:
                            logger.error("Mouse safety release failed: %s", type(exc).__name__)
                        return
                    self._emit_input_observation(
                        "host_input_rejected", data, status="stale-lease", reason="stale-lease",
                    )
                    logger.warning("Ignoring input that does not match the active lease binding")
                    return
            elif viewer_id and getattr(self, "current_viewer_id", None) and viewer_id != self.current_viewer_id:
                self._emit_input_observation(
                    "host_input_rejected", data, status="stale-lease", reason="stale-lease",
                )
                logger.warning("Ignoring input from stale viewer")
                return

            if input_type not in ("mouse", "keyboard", "command"):
                self._emit_input_observation(
                    "host_input_rejected", data, status="invalid-input", reason="invalid-input",
                )
                logger.warning("Ignoring input with unknown type")
                return
            payload = data.get("payload", {})
            if not isinstance(payload, dict):
                self._emit_input_observation(
                    "host_input_rejected", data, status="invalid-input", reason="invalid-input",
                )
                logger.warning("Ignoring input with invalid payload type=%s", type(payload).__name__)
                return
            if input_type == "mouse":
                if not self._input_coordinate_is_valid(payload.get("relX")):
                    self._emit_input_observation(
                        "host_input_rejected", data, status="invalid-input", reason="invalid-input",
                    )
                    logger.warning("Ignoring input with invalid mouse coordinate field=relX")
                    return
                if not self._input_coordinate_is_valid(payload.get("relY")):
                    self._emit_input_observation(
                        "host_input_rejected", data, status="invalid-input", reason="invalid-input",
                    )
                    logger.warning("Ignoring input with invalid mouse coordinate field=relY")
                    return

            transport = data.get("transport", "socket")
            if not isinstance(transport, str) or transport not in {"datachannel", "socket", "none"}:
                transport = "socket"
            self._input_event_count = int(getattr(self, "_input_event_count", 0) or 0) + 1
            self._last_input_at_monotonic = time.perf_counter()
            accepted = True
            self._emit_input_observation(
                "host_input_received", data, status="accepted",
                admission_wait_ms=admission_wait_ms,
            )
            if input_type == "keyboard" and action == "reset":
                logger.info("Keyboard reset observed transport=%s", transport)
            if input_type == "keyboard" and action != "reset":
                self.overlay.send({
                    "type": "key",
                    "text": format_keyboard_command(action, payload),
                    "viewerId": data.get("viewerId")
                })

            input_adapter = getattr(self, "input_adapter", None) or getattr(self, "input_handler", None)
            if not self._authority_matches(authority):
                return
            adapter_started = time.perf_counter()
            try:
                if input_type == "keyboard":
                    result = await input_adapter.apply_keyboard(data, transport=transport)
                else:
                    result = await input_adapter.handle_input(data)
            except Exception as exc:
                local_execute_ms = (time.perf_counter() - adapter_started) * 1000
                self._emit_input_observation(
                    "host_input_result",
                    data,
                    status="execution-failed",
                    reason="adapter-error",
                    local_execute_ms=local_execute_ms,
                )
                logger.error("Input adapter failed: %s", type(exc).__name__)
                return

            if not self._authority_matches(authority):
                return
            local_execute_ms = (time.perf_counter() - adapter_started) * 1000
            applied_ns = time.monotonic_ns()
            try:
                self._note_input_applied(result, authority, applied_ns, input_type=input_type, action=action)
            except Exception:
                pass  # optional observation cannot change ACK or authority
            result_data = dict(data)
            if isinstance(result, dict) and isinstance(result.get("inputIds"), (list, tuple)):
                result_data["inputIds"] = result["inputIds"]
            result_status = self._input_result_status(result)
            result_applied_seq = result.get("appliedSeq") if isinstance(result, dict) else None
            self._emit_input_observation(
                "host_input_result",
                result_data,
                status=result_status,
                applied_seq=result_applied_seq,
                local_execute_ms=local_execute_ms,
            )
            if isinstance(result, dict):
                await self._send_input_ack(data, result, local_execute_ms)
                if not self._authority_matches(authority):
                    return
            return result
        except Exception as exc:
            if accepted:
                self._emit_input_observation(
                    "host_input_result",
                    data if isinstance(data, dict) else {},
                    status="execution-failed",
                    reason="adapter-error",
                    local_execute_ms=(time.perf_counter() - adapter_started) * 1000
                    if adapter_started is not None else None,
                )
            else:
                self._emit_input_observation(
                    "host_input_rejected", data if isinstance(data, dict) else {},
                    status="invalid-input", reason="invalid-input",
                )
            logger.error("Input handling error: %s", type(exc).__name__)

    def _mirror_socket_reset_ack(self, data, ack, authority):
        """Best-effort return path for one already-applied Socket reset only."""
        try:
            ids = data.get("inputIds")
            if (type(data.get("schemaVersion")) is not int or data["schemaVersion"] != 2
                    or data.get("transport") != "socket" or data.get("action") != "reset"
                    or data.get("type") not in {"mouse", "keyboard"}
                    or not isinstance(ids, list) or len(ids) != 1
                    or not isinstance(ids[0], str) or not 1 <= len(ids[0]) <= 128
                    or ack.get("inputIds") != ids or ack.get("inputType") != data["type"]
                    or ack.get("schemaVersion") != 2 or ack.get("leaseEpoch") != data.get("leaseEpoch")
                    or ack.get("transport") != "socket"
                    or ack.get("status") not in {"applied", "duplicate"}
                    or type(data.get("seq")) is not int or data["seq"] < 1
                    or type(ack.get("appliedSeq")) is not int or ack["appliedSeq"] < data["seq"]):
                return False
            binding = getattr(self, "_active_input_binding", None)
            pc = getattr(self, "pc", None)
            channel = getattr(self, "_input_datachannel", None)
            owner = getattr(self, "_input_datachannel_owner", None)
            if (not isinstance(binding, dict) or pc is None or channel is None
                    or type(owner) is not tuple or len(owner) != 5
                    or owner[0] is not pc or owner[1] is not channel
                    or not getattr(self, "_signal_ready", False)
                    or not self._authority_matches(authority)
                    or any(data.get(key) != binding.get(key) for key in ("viewerId", "leaseId", "leaseEpoch"))
                    or getattr(pc, "_wrd_owner", None) != tuple(binding.get(key) for key in ("viewerId", "leaseId", "leaseEpoch"))
                    or owner[2:] != tuple(binding.get(key) for key in (
                        "connectionAttemptId", "connectionAttemptSequence", "connectionGeneration"))
                    or not isinstance(owner[2], str) or not owner[2]
                    or type(owner[3]) is not int or owner[3] < 1
                    or type(owner[4]) is not int or owner[4] < 1
                    or getattr(pc, "connectionState", None) != "connected"
                    or getattr(channel, "readyState", None) != "open"):
                return False
            mirror = {key: ack[key] for key in (
                "type", "schemaVersion", "inputType", "leaseEpoch", "appliedSeq", "status",
                "pressedKeyCount", "modifierMask", "inputIds", "connectionAttemptId", "hostExecuteMs", "transport",
                "timingSchemaVersion", "hostAdapterAwaitMs", "hostQueueMs", "hostApplyMs",
            ) if key in ack}
            serialized = json.dumps({**mirror, "resetAckMirrorVersion": 1})
            buffered = getattr(channel, "bufferedAmount", None)
            if (len(serialized) > RESET_ACK_MIRROR_MAX_PACKET_BYTES
                    or type(buffered) is not int or buffered < 0
                    or buffered + len(serialized) > RESET_ACK_MIRROR_MAX_BUFFER_BYTES
                    or not self._authority_matches(authority)
                    or self.pc is not pc or self._input_datachannel is not channel
                    or self._input_datachannel_owner is not owner):
                return False
            # No await between ownership checks and this enqueue. Never retry
            # after Socket emit, when a successor peer may already be current.
            channel.send(serialized)
            return True
        except Exception:
            # A bad/missing DC cannot suppress the original Socket ACK.
            return False

    async def _send_input_ack(self, data, result, local_execute_ms):
        input_ids = result.get("inputIds", []) if isinstance(result, dict) else []
        if not input_ids:
            return False
        raw_transport = data.get("transport") if isinstance(data, dict) else None
        transport = raw_transport if isinstance(raw_transport, str) and raw_transport in {
            "datachannel", "socket", "none",
        } else "socket"
        # _execute_input already fenced the completed native result. Capture
        # its current authority before constructing the ACK, without yielding.
        mirror_authority = None
        if transport == "socket":
            try:
                mirror_authority = self._capture_authority()
            except Exception:
                pass
        if data.get("schemaVersion") == 2 and data.get("type") == "mouse":
            # Mouse actions use the v2 envelope but intentionally do not share
            # the ordered keyboard sequence/state contract. Keep their ACK
            # independently correlatable by lease and input id.
            ack = {
                "type": "input_ack",
                "schemaVersion": 2,
                "inputType": "mouse",
                "leaseEpoch": data.get("leaseEpoch"),
                **({"appliedSeq": result["appliedSeq"]} if result.get("appliedSeq") is not None else {}),
                "status": "applied" if result.get("status") == "unordered" else (result.get("status") or "applied"),
                "inputIds": list(input_ids),
                **({"connectionAttemptId": data.get("connectionAttemptId")}
                   if isinstance(data.get("connectionAttemptId"), str) else {}),
                "hostExecuteMs": local_execute_ms if relay_ack_duration_ms(0, local_execute_ms) is not None else None,
                "transport": transport,
            }
        elif data.get("schemaVersion") == 2:
            # v2 keyboard transport acknowledges the applied sequence and the
            # Host's post-execution state; never echo the input payload.
            pressed_key_count = result.get("pressedKeyCount")
            modifier_mask = result.get("modifierMask")
            if not isinstance(pressed_key_count, int):
                pressed_key_count = len(getattr(self.input_handler, "_pressed_key_codes", ()))
            if not isinstance(modifier_mask, int):
                modifier_mask = int(getattr(self.input_handler, "_modifier_flags", 0) or 0)
            status = result.get("status") or "applied"
            if status not in V2_INPUT_ACK_STATUSES:
                status = "execution-failed"
            ack = {
                "type": "input_ack",
                "schemaVersion": 2,
                "inputType": data.get("type"),
                "leaseEpoch": data.get("leaseEpoch"),
                "appliedSeq": result.get("appliedSeq", data.get("seq")),
                "status": status,
                "pressedKeyCount": max(0, pressed_key_count),
                "modifierMask": max(0, modifier_mask),
                "inputIds": list(input_ids),
                **({"connectionAttemptId": data.get("connectionAttemptId")}
                   if isinstance(data.get("connectionAttemptId"), str) else {}),
                "hostExecuteMs": local_execute_ms if relay_ack_duration_ms(0, local_execute_ms) is not None else None,
                "transport": transport,
            }
        else:
            ack = {
                "type": "input_ack",
                "schemaVersion": 1,
                "inputIds": list(input_ids),
                "hostExecuteMs": local_execute_ms if relay_ack_duration_ms(0, local_execute_ms) is not None else None,
                "transport": transport,
            }
        ack.update({
            "timingSchemaVersion": 1,
            "hostAdapterAwaitMs": ack["hostExecuteMs"],
            **{name: result.get(name) if relay_ack_duration_ms(0, result.get(name)) is not None else None
               for name in ("hostQueueMs", "hostApplyMs")},
        })
        if transport == "socket" and result.get("status") in {"applied", "duplicate"}:
            try:
                self._mirror_socket_reset_ack(data, ack, mirror_authority)
            except Exception:
                pass  # Preserve Socket delivery even for partial/older adapters.
        accepted = False
        try:
            if transport == "datachannel":
                channel = self.get_input_datachannel()
                if channel is None or not hasattr(channel, "send"):
                    return False
                channel.send(json.dumps(ack))
                accepted = True
            elif self.sio is not None:
                await self.sio.emit("input-ack", {
                    **ack,
                    "viewerId": data.get("viewerId"),
                })
                accepted = True
        except Exception as exc:
            logger.error("Input ACK enqueue failed: %s", type(exc).__name__)
            accepted = False
        finally:
            result_data = dict(data) if isinstance(data, dict) else {}
            result_data["inputIds"] = input_ids
            self._emit_input_observation(
                "host_input_ack_sent",
                result_data,
                status=self._input_result_status(result),
                applied_seq=result.get("appliedSeq") if isinstance(result, dict) else None,
                ack_accepted=accepted,
            )
        return accepted

    async def _initialize_signal_authority(self, connection):
        """Retry the authenticated connection's actual reset before opening input."""
        if (connection != getattr(self, "_signal_generation", 0)
                or connection != getattr(self, "_signal_authenticated_generation", None)):
            return False
        authority = self._capture_authority()
        try:
            reset = await self._reset_keyboard_lifecycle("signal-connected")
        except Exception:
            return False
        if (connection != getattr(self, "_signal_generation", 0)
                or not self._authority_matches(authority)
                or not isinstance(reset, dict) or reset.get("status") != "applied"):
            return False
        self._control_operation = None
        self._signal_ready = True
        return True

    async def on_connected(self, data):
        previous = getattr(self, "_signal_init_event", None)
        if previous is not None:
            previous.set()
        self._signal_generation = getattr(self, "_signal_generation", 0) + 1
        connection = self._signal_generation
        self._signal_authenticated_generation = connection
        initialized = self._signal_init_event = asyncio.Event()
        self._advance_authority()
        self._signal_ready = False
        self._active_input_binding = None
        try:
            await self._initialize_signal_authority(connection)
        finally:
            initialized.set()
        logger.info("Authenticated signaling connection initialization finished")

    def build_event_loop_lag_context(self, *, lag_ms, sample_count, max_lag_ms, task_count):
        usage = resource.getrusage(resource.RUSAGE_SELF)
        try:
            system_load_1 = round(float(os.getloadavg()[0]), 3)
        except (AttributeError, OSError):
            system_load_1 = None
        try:
            logical_cpu_count = max(1, int(os.cpu_count() or 0))
        except (AttributeError, TypeError, ValueError):
            logical_cpu_count = None
        scheduler_load_ratio = (
            round(system_load_1 / logical_cpu_count, 3)
            if system_load_1 is not None and logical_cpu_count else None)
        scheduler_load_class = (
            "unknown" if scheduler_load_ratio is None else
            "critical" if scheduler_load_ratio >= 2.0 else
            "elevated" if scheduler_load_ratio >= 1.0 else "normal")
        last_input_at = getattr(self, "_last_input_at_monotonic", None)
        last_input_age_ms = None
        if isinstance(last_input_at, (int, float)):
            last_input_age_ms = round(max(0.0, (time.perf_counter() - last_input_at) * 1000), 3)
        relay = getattr(self, "relay_streamer", None)
        pending_relay_frames = 0
        if relay is not None and hasattr(relay, "pending_frame_count"):
            pending_relay_frames = int(relay.pending_frame_count())
        profile = getattr(self, "media_profile", {}) or {}
        pc = getattr(self, "pc", None)
        screen_track = getattr(self, "screen_track", None)
        capture = unavailable_capture_observation()
        try:
            capture_reader = getattr(screen_track, 'capture_observation_snapshot', None)
            if callable(capture_reader):
                capture = capture_reader(time.monotonic_ns())
        except Exception:
            capture = unavailable_capture_observation()
        input_handler = getattr(self, "input_handler", None)
        observer = getattr(self, '_runtime_observability', None)
        runtime_context = observer.snapshot() if observer is not None else RuntimeObservability().snapshot()
        sampler = getattr(self, '_resource_sampler', None)
        resources = sampler.snapshot() if sampler is not None else {
            "available": False, "ageMs": None, "status": "unavailable",
            "swapInBytesPerSec": None, "swapOutBytesPerSec": None,
            "memoryPressure": "unknown",
        }
        severity = "critical" if float(max_lag_ms) >= 100 else (
            "warning" if float(max_lag_ms) > 20 else "normal")
        return {
            "lagMs": round(max(0.0, float(lag_ms)), 3),
            "maxLagMs": round(max(0.0, float(max_lag_ms)), 3),
            "sampleCount": int(sample_count),
            "severity": severity,
            "mediaProfile": str(profile.get("profile") or "unknown"),
            "targetFps": int(profile.get("target_fps") or getattr(screen_track, "_target_fps", 0) or 0),
            "pcState": str(getattr(pc, "connectionState", "none") or "none"),
            "iceState": str(getattr(pc, "iceConnectionState", "none") or "none"),
            "captureSeq": int(getattr(screen_track, "_capture_seq", 0) or 0),
            "capture": capture,
            "inputEventCount": int(getattr(self, "_input_event_count", 0) or 0),
            "lastInputAgeMs": last_input_age_ms,
            "inputWaiters": int(getattr(input_handler, "_lock_waiters", 0) or 0),
            "relayRunning": bool(getattr(relay, "running", getattr(relay, "enabled", False))),
            "pendingRelayFrames": pending_relay_frames,
            "taskCount": int(task_count),
            "threadCount": threading.active_count(),
            "processCpuSeconds": round(float(usage.ru_utime + usage.ru_stime), 3),
            **runtime_context,
            "resources": resources,
            "systemLoad1": system_load_1,
            # This is runnable-work pressure per logical CPU, not CPU
            # utilization. Keep the raw load for correlation and make the
            # interpretation explicit so high-load windows are reviewable.
            "logicalCpuCount": logical_cpu_count,
            "schedulerLoadRatio": scheduler_load_ratio,
            "schedulerLoadClass": scheduler_load_class,
        }

    def _update_diagnostic_pressure(self, context):
        """Update the disposable diagnostic gate from the latest pressure sample.

        This method is deliberately synchronous and bounded.  It only changes
        a scalar admission flag; it never waits on a data channel, touches the
        input queue, or changes media settings.  The event-loop monitor calls it
        once per diagnostic window, and the latest values are used so the gate
        naturally recovers after load subsides.
        """
        if not isinstance(context, dict):
            return False
        track = getattr(self, "screen_track", None)
        if track is None:
            return False
        gate = getattr(track, "_diagnostic_admission", None)
        if gate is None:
            # DiagnosticAdmission is tiny and has no I/O.  Eagerly creating it
            # here means pressure protection is active even before the first
            # capture_stats/frame_timing row has been attempted.
            try:
                gate = DiagnosticAdmission()
                track._diagnostic_admission = gate
            except Exception:
                return False
        setter = getattr(gate, "set_pressure", None)
        if not callable(setter):
            return False

        def at_least(value, threshold):
            return (isinstance(value, (int, float)) and not isinstance(value, bool)
                    and math.isfinite(value) and value >= threshold)

        capture = context.get("capture")
        if not isinstance(capture, dict):
            capture = {}
        cadence = capture.get("cadence")
        if not isinstance(cadence, dict):
            cadence = {}
        last_interval = cadence.get("lastInterval")
        if not isinstance(last_interval, dict):
            last_interval = {}
        loop_lag = context.get("lagMs")
        if loop_lag is None:
            loop_lag = context.get("maxLagMs")
        capture_duration = capture.get("lastDurationMs")
        if capture_duration is None:
            capture_duration = capture.get("maxDurationMs")
        capture_interval = last_interval.get("intervalMs")
        if capture_interval is None:
            maximum_interval = cadence.get("maxInterval")
            if isinstance(maximum_interval, dict):
                capture_interval = maximum_interval.get("intervalMs")

        # Use current/last values for recovery.  The context also carries
        # rolling maxima, but those intentionally remain evidence and should
        # not hold the gate open forever after a single old stall.
        pressure = any((
            at_least(context.get("schedulerLoadRatio"), DIAGNOSTIC_PRESSURE_SCHEDULER_RATIO),
            at_least(loop_lag, DIAGNOSTIC_PRESSURE_LOOP_LAG_MS),
            at_least(capture.get("currentGrabAgeMs"), DIAGNOSTIC_PRESSURE_CAPTURE_AGE_MS),
            at_least(capture_duration, DIAGNOSTIC_PRESSURE_CAPTURE_DURATION_MS),
            at_least(capture_interval, DIAGNOSTIC_PRESSURE_CAPTURE_INTERVAL_MS),
        ))
        previous = bool(getattr(gate, "pressure_active", False))
        try:
            active = bool(setter(pressure))
        except Exception:
            return previous
        if active != previous:
            emit_host_event(
                logger,
                event="host_diagnostic_pressure",
                message=("Disposable Host diagnostics shed under scheduler/capture pressure"
                         if active else "Disposable Host diagnostic pressure cleared"),
                level="warning" if active else "info",
                meta={
                    "pressureActive": active,
                    "schedulerLoadRatio": context.get("schedulerLoadRatio"),
                    "lagMs": loop_lag,
                    "captureCurrentGrabAgeMs": capture.get("currentGrabAgeMs"),
                    "captureLastDurationMs": capture_duration,
                    "captureLastIntervalMs": capture_interval,
                },
            )
        return active

    def _should_process_offer(self, viewer_id, offer_epoch):
        """Return whether an offer is current, tracking epochs per viewer socket."""
        pc_state = self.pc.connectionState if self.pc is not None else None
        pc_active = pc_state not in (None, 'failed', 'closed')

        if not pc_active:
            if self._offer_epoch > 0:
                logger.info("Resetting offer epoch from %s to 0 (no active PC)", self._offer_epoch)
            self._offer_epoch = 0
            self.current_viewer_id = None

        if offer_epoch is None:
            if pc_active:
                logger.warning("Ignoring duplicate offer from old viewer (pcState=%s)", pc_state)
                return False
            self.current_viewer_id = viewer_id
            return True

        if viewer_id and viewer_id != self.current_viewer_id:
            if self.current_viewer_id is not None:
                logger.warning(
                    "Viewer takeover: new viewer %s replacing %s (pcState=%s, epoch=%s)",
                    viewer_id,
                    self.current_viewer_id,
                    pc_state,
                    self._offer_epoch,
                )
            self.current_viewer_id = viewer_id
            self._offer_epoch = 0

        if offer_epoch <= self._offer_epoch:
            logger.warning(
                "Ignoring stale/duplicate offer viewer=%s epoch=%s <= current=%s",
                viewer_id,
                offer_epoch,
                self._offer_epoch,
            )
            return False

        self._offer_epoch = offer_epoch
        self.current_viewer_id = viewer_id
        return True

    def _offer_attempt_is_stale(self, viewer_id, offer_sequence):
        """Return True when a newer tunnel/bind sequence already owns this viewer."""
        binding = getattr(self, "_active_input_binding", None)
        if not isinstance(binding, dict):
            return False
        if binding.get("viewerId") != viewer_id:
            return False
        current_sequence = binding.get("connectionAttemptSequence")
        if not isinstance(current_sequence, int) or current_sequence < 1:
            return False
        if not isinstance(offer_sequence, int) or offer_sequence < 1:
            # A newer explicit bind already advanced authority; bare offers must not
            # clobber tunnel attempt ownership after mode switch.
            return True
        return offer_sequence < current_sequence

    @staticmethod
    def _binding_matches(left, right):
        return bool(left) and bool(right) and all(
            left.get(field) == right.get(field)
            for field in ("viewerId", "leaseId", "leaseEpoch", "connectionGeneration")
        )

    def _lab_host_selected_pair(self):
        """Read aiortc's nominated ICE pair for the disposable Lab only."""
        if not self._lab_loss_trace_enabled or self.pc is None:
            return None
        try:
            ice = self.pc.sctp.transport.transport
            nominated = getattr(getattr(ice, "_connection"), "_nominated", {})
            pair = nominated.get(1) if isinstance(nominated, dict) else None
            if pair is None and isinstance(nominated, dict) and len(nominated) == 1:
                pair = next(iter(nominated.values()))
            local, remote = getattr(pair, "local_candidate", None), getattr(pair, "remote_candidate", None)
            def candidate(value, identifier):
                host, port, protocol = getattr(value, "host", None), getattr(value, "port", None), str(getattr(value, "transport", "udp")).lower()
                kind = str(getattr(value, "type", "host")).lower()
                if not isinstance(host, str) or not isinstance(port, int) or protocol != "udp": return None
                return {"id": identifier, "candidateType": kind, "address": host, "port": port, "protocol": protocol}
            local_row, remote_row = candidate(local, "host-local"), candidate(remote, "host-remote")
            ssrc = self._frame_trace_registry.latest_lab_rtp_ssrc() if self._frame_trace_registry is not None else None
            if local_row is None or remote_row is None or not isinstance(ssrc, int): return None
            return {"type": "loss_lab_host_selected_pair", "schemaVersion": 1, "pairId": "host-nominated",
                    "localCandidateId": local_row["id"], "remoteCandidateId": remote_row["id"],
                    "local": local_row, "remote": remote_row, "videoSsrc": ssrc}
        except Exception:
            return None

    def _is_live_input_channel(self, channel):
        return channel is not None and (
            channel is getattr(self, "_input_datachannel", None)
            or channel is getattr(self, "_input_move_datachannel", None)
        )

    @staticmethod
    def _datachannel_observation(data):
        if not isinstance(data, dict):
            return {"transport": "datachannel"}
        observation = dict(data)
        observation["transport"] = "datachannel"
        return observation

    def _prepare_bound_datachannel_input(self, binding, data, channel=None):
        """Stamp one DataChannel message with the current live lease.

        Control grant updates `_active_input_binding` without a new offer.
        The live input/input-move channels must follow that lease; a captured
        snapshot from channel-open is only used to reject leftover channels.
        """
        if not isinstance(data, dict):
            self._emit_input_observation(
                "host_input_rejected", self._datachannel_observation(data),
                status="invalid-input", reason="invalid-envelope",
            )
            return None
        if self._input_is_keepalive(data):
            return None
        active = getattr(self, "_active_input_binding", None)
        if self._is_live_input_channel(channel) and isinstance(active, dict):
            binding = active
        elif not self._binding_matches(binding, active):
            self._emit_input_observation(
                "host_input_rejected", self._datachannel_observation(data),
                status="stale-lease", reason="unbound-channel",
            )
            return None
        if not isinstance(binding, dict):
            self._emit_input_observation(
                "host_input_rejected", self._datachannel_observation(data),
                status="stale-lease", reason="unbound-channel",
            )
            return None
        if data.get("schemaVersion") == 2 and (
            data.get("leaseId") != binding.get("leaseId")
            or data.get("leaseEpoch") != binding.get("leaseEpoch")
        ):
            self._emit_input_observation(
                "host_input_rejected", self._datachannel_observation(data),
                status="stale-lease", reason="stale-lease",
            )
            return None
        bound = dict(data)
        bound.update({
            "viewerId": binding["viewerId"],
            "leaseId": binding["leaseId"],
            "leaseEpoch": binding["leaseEpoch"],
            "connectionGeneration": binding["connectionGeneration"],
            "transport": "datachannel",
        })
        return bound

    def _schedule_input_lifecycle(self, coroutine):
        """Keep callback-created work bounded and observable during teardown."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return None
        task = loop.create_task(coroutine)
        tasks = getattr(self, "_input_lifecycle_tasks", None)
        if tasks is None:
            tasks = self._input_lifecycle_tasks = set()
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        return task

    def _input_observation_scope(self):
        binding = getattr(self, "_active_input_binding", None) or {}
        attempt = binding.get("connectionAttemptId")
        generation = binding.get("connectionAttemptSequence")
        epoch = binding.get("leaseEpoch")
        if not isinstance(attempt, str) or not attempt or not isinstance(generation, int) or not isinstance(epoch, int):
            return None
        return (attempt, generation, epoch)

    def _note_input_applied(self, result, authority, applied_ns, *, input_type=None, action=None):
        if not self._authority_matches(authority) or not isinstance(result, dict): return
        scope = self._input_observation_scope()
        if (scope is None or not globals().get("_rtp_observer_ready", False)
                or not getattr(globals().get("_rtp_frame_observer"), "enabled", False)): return
        causality = getattr(self, "_input_frame_causality", None)
        if causality is None:
            causality = self._input_frame_causality = InputFrameCausality()
        causality.reset_scope(scope)
        status = result.get("status")
        if status == "unordered" and (input_type, action) != ("mouse", "move"): return
        causality.note_applied(result.get("inputIds") or (), scope=scope, applied_ns=applied_ns,
                              status="applied" if status == "unordered" else status)

    def _commit_input_frame(self, key, scope, ssrc, timestamp):
        if scope != self._input_observation_scope(): return
        ids = self._input_frame_causality.commit_first_packet(key, wire_timestamp=timestamp, ssrc=ssrc, scope=scope)
        if not ids: return
        dc = self.get_input_datachannel()
        if dc is not None and hasattr(dc, "send"):
            dc.send(json.dumps({"type": "input_frame_binding", "schemaVersion": 1,
                "scope": {"connectionAttemptId": scope[0], "generation": scope[1], "leaseEpoch": scope[2]},
                "streamId": key.stream_id, "captureSeq": key.capture_seq,
                "encoderTimestamp": key.encoder_timestamp, "wireTimestamp": timestamp, "ssrc": ssrc,
                "captureFresh": True, "captureAfterApplied": True, "inputIds": ids}))

    def _advance_authority(self):
        causality = getattr(self, "_input_frame_causality", None)
        if causality is not None: causality.reset_scope(None)
        queue = getattr(self, '_input_admission', None)
        if queue is not None:
            queue.freeze(self._capture_authority(), 'authority-transition')
        self._authority_revision = int(getattr(self, "_authority_revision", 0)) + 1

    def _capture_authority(self):
        """Immutable scope shared by control, media and input queue admission."""
        binding = getattr(self, "_active_input_binding", None) or {}
        return (getattr(self, "_authority_revision", 0), *(binding.get(key) for key in (
            "viewerId", "leaseId", "leaseEpoch", "connectionAttemptId",
            "connectionAttemptSequence", "connectionGeneration")))

    def _authority_matches(self, snapshot):
        return snapshot == self._capture_authority()

    def _authority_input_queue(self):
        # This queue orders adapter rebinding against reset. The adapters' own
        # queues drain native in-flight work before reset returns (M3 may replace
        # that wait with reset_after_quiescent, using this same authority).
        if not hasattr(self, "_authority_input_lock"):
            self._authority_input_lock = asyncio.Lock()
        return self._authority_input_lock

    async def _bind_input_authority(self, binding, authority):
        async with self._authority_input_queue():
            if not self._authority_matches(authority):
                return False
            result = await self.input_handler.transition_keyboard(
                connection_generation=binding["connectionGeneration"],
                lease_id=binding["leaseId"], lease_epoch=binding["leaseEpoch"],
            )
            if not self._authority_matches(authority):
                return False
            desktop = await self._transition_desktop_writes(
                lease_id=binding["leaseId"], lease_epoch=binding["leaseEpoch"],
            )
            return (self._authority_matches(authority)
                    and isinstance(result, dict) and result.get("status") == "applied"
                    and getattr(desktop, "status", None) == "applied")

    async def _transition_desktop_writes(self, *, lease_id, lease_epoch):
        """Use the serialized desktop transition when the handler provides it."""
        transition_async = getattr(self.input_handler, "transition_desktop_writes_async", None)
        if callable(transition_async):
            return await transition_async(
                lease_id=lease_id,
                lease_epoch=lease_epoch,
            )
        result = self.input_handler.transition_desktop_writes(
            lease_id=lease_id,
            lease_epoch=lease_epoch,
        )
        if inspect.isawaitable(result):
            return await result
        return result

    def _handle_datachannel_close(self, channel, _captured_binding=None):
        """Only the active reliable input channel can end a keyboard lease."""
        if getattr(channel, "label", None) == "input-move":
            if channel is getattr(self, "_input_move_datachannel", None):
                self._input_move_datachannel = None
            return
        if getattr(channel, "label", None) != "input":
            return
        if channel is not getattr(self, "_input_datachannel", None):
            return
        self._input_datachannel = None
        self._input_datachannel_owner = None
        # The channel callback captures the binding that existed at open time,
        # but a control grant can update the live lease without rebuilding the
        # peer connection.  Always reset using the current active binding while
        # this channel is still the live input channel; never gate cleanup on
        # the stale callback snapshot.
        active_binding = getattr(self, "_active_input_binding", None)
        active_epoch = (
            active_binding.get("leaseEpoch")
            if isinstance(active_binding, dict) else None
        )
        self._schedule_input_lifecycle(
            self._reset_keyboard_lifecycle(
                "datachannel-closed",
                lease_epoch=active_epoch,
                authority=self._capture_authority(),
            )
        )

    async def _reset_keyboard_lifecycle(self, reason, lease_epoch=None, authority=None):
        handler = getattr(self, "input_handler", None)
        if handler is None:
            return None
        authority = self._capture_authority() if authority is None else authority
        async with self._authority_input_queue():
            if not self._authority_matches(authority):
                return {"status": "rejected"}
            async def apply_reset():
                result = await handler.reset_keyboard(reason=reason, lease_epoch=lease_epoch)
                # Both native queues must finish before C can grant new authority.
                reset_desktop = getattr(handler, "reset_desktop_writes", None)
                if callable(reset_desktop):
                    desktop = await reset_desktop(reason=reason)
                    if isinstance(desktop, dict) and desktop.get('status') != 'applied':
                        return {'status': 'rejected'}
                else:
                    handler.release_all_mouse_buttons(reason=reason)
                return result
            queue = getattr(self, '_input_admission', None)
            if queue is not None:
                result = await queue.reset_after_quiescent(authority, apply_reset)
                if (result.get('status') == 'applied' and self._authority_matches(authority)
                        and getattr(self, '_active_input_binding', None) is not None):
                    queue.resume()
                return result
            return await apply_reset()

    async def _emit_control_transition_ack(self, lease_epoch, status, reason=None):
        sio = getattr(self, "sio", None)
        if sio is None:
            return
        payload = {"leaseEpoch": lease_epoch, "status": status}
        if reason is not None:
            payload["reason"] = reason
        await sio.emit("control-transition-ack", payload)

    async def on_control_transition(self, data):
        """Acknowledge Signal's reset barrier before any new keyboard lease is active."""
        lock = getattr(self, "_control_transition_lock", None)
        if lock is None:
            lock = self._control_transition_lock = asyncio.Lock()
        connection = getattr(self, "_signal_generation", 0)
        initialized = getattr(self, "_signal_init_event", None)
        if initialized is not None:
            await initialized.wait()
        async with lock:
            if connection != getattr(self, "_signal_generation", 0):
                return
            if not getattr(self, "_signal_ready", True):
                # Failed initialization is retryable by the next current Signal
                # operation. Never admit input or acknowledge applied before it.
                ready = initialized is not None and await self._initialize_signal_authority(connection)
                if not ready:
                    if connection == getattr(self, "_signal_generation", 0) and isinstance(data, dict):
                        epoch = data.get("leaseEpoch")
                        if type(epoch) is int and epoch >= 1:
                            await self._emit_control_transition_ack(epoch, "rejected", reason="initialization-reset-failed")
                    return
            await self._apply_control_transition(data)

    async def on_viewer_session_rebind(self, data):
        authority = self._capture_authority()
        lock = getattr(self, "_offer_lock", None)
        if lock is None:
            lock = self._offer_lock = asyncio.Lock()
        async with lock:
            if not self._authority_matches(authority):
                return {"status": "rejected"}
            media_lock = getattr(self, "_media_activity_lock", None)
            if media_lock is None:
                media_lock = self._media_activity_lock = asyncio.Lock()
            # Offer processing never takes the media lock, and media handlers
            # never take the offer lock. Finish old media writes before moving
            # their viewer identity so they cannot restore the old socket later.
            async with media_lock:
                if not self._authority_matches(authority):
                    return {"status": "rejected"}
                return self._apply_viewer_session_rebind(data)

    def _apply_viewer_session_rebind(self, data):
        """Move an authenticated page's socket identity without resetting input.

        Only Signal emits this event after validating its reconnect grace. The
        lease and attempt must already belong to the old socket on this Host;
        this event cannot establish authority or adopt a different attempt.
        Keep validation and mutation together without yielding to input work.
        """
        if not isinstance(data, dict):
            return {"status": "rejected"}
        binding = getattr(self, "_active_input_binding", None)
        previous = data.get("previousViewerId")
        viewer = data.get("viewerId")
        if (
            not isinstance(binding, dict)
            or not isinstance(previous, str) or not previous
            or not isinstance(viewer, str) or not viewer or viewer == previous
            or binding.get("viewerId") != previous
            or not isinstance(data.get("leaseId"), str)
            or len(data["leaseId"]) < 16
            or data["leaseId"] != binding.get("leaseId")
            or type(data.get("leaseEpoch")) is not int
            or data["leaseEpoch"] < 1
            or data["leaseEpoch"] != binding.get("leaseEpoch")
            or getattr(self, "current_viewer_id", None) not in (None, previous)
        ):
            return {"status": "rejected"}

        media = getattr(self, "_media_activity_binding", None)
        if isinstance(media, dict) and media.get("viewerId") not in (None, previous):
            return {"status": "rejected"}
        # A control re-grant may replace the input binding while retaining its
        # peer. Media demand retains the peer's attempt authority in that case.
        for field in ("connectionAttemptId", "connectionAttemptSequence"):
            expected = binding.get(field)
            media_value = media.get(field) if isinstance(media, dict) else None
            if expected is not None and media_value is not None and expected != media_value:
                return {"status": "rejected"}
            expected = expected if expected is not None else media_value
            received = data.get(field)
            if received != expected or type(received) is not type(expected):
                return {"status": "rejected"}

        relay = getattr(self, "relay_streamer", None)
        relay_viewer = getattr(relay, "viewer_id", None)
        if relay_viewer not in (None, previous):
            return {"status": "rejected"}
        queue = getattr(self, '_input_admission', None)
        if queue is not None and (queue.snapshot()['inFlightCount'] or queue.snapshot()['pendingCount']
                                  or queue.unordered_snapshot()['inFlightCount'] or queue.unordered_snapshot()['pendingCount']
                                  or queue.snapshot()['frozen']):
            return {'status': 'rejected'}
        self._advance_authority()
        binding["viewerId"] = viewer
        if queue is not None:
            queue.resume()
        if getattr(self, "pc", None) is not None:
            self.pc._wrd_owner = (viewer, binding["leaseId"], binding["leaseEpoch"])
        if getattr(self, "current_viewer_id", None) == previous:
            self.current_viewer_id = viewer
        if isinstance(media, dict) and media.get("viewerId") == previous:
            media["viewerId"] = viewer
        if relay_viewer == previous:
            relay.viewer_id = viewer
        logger.info("Viewer session rebound without input reset epoch=%s", data["leaseEpoch"])
        return {"status": "applied"}

    async def _apply_control_transition(self, data):
        if not isinstance(data, dict) or not getattr(self, "_signal_ready", True):
            return
        lease_epoch = data.get("leaseEpoch")
        if type(lease_epoch) is not int or lease_epoch < 1:
            return
        viewer_id, lease_id = data.get("viewerId"), data.get("leaseId")
        grant = isinstance(viewer_id, str) and bool(viewer_id)
        kind = "grant" if grant else "reset"
        active = getattr(self, "_active_input_binding", None) or {}
        operation = getattr(self, "_control_operation", None)
        if operation is None and active.get("leaseEpoch"):
            operation = (active["leaseEpoch"], "grant", "applied")
        if operation:
            epoch, previous_kind, outcome = operation
            if lease_epoch < epoch or (lease_epoch == epoch and kind != previous_kind):
                return
            if lease_epoch == epoch and outcome == "applied":
                if kind == "reset":
                    await self._emit_control_transition_ack(lease_epoch, "applied")
                return
        self._control_operation = (lease_epoch, kind, "pending")
        self._advance_authority()
        self._active_input_binding = None
        self._connection_generation = int(getattr(self, "_connection_generation", 0)) + 1
        authority = self._capture_authority()

        async def reject():
            if self._authority_matches(authority):
                self._control_operation = (lease_epoch, kind, "rejected")
                await self._emit_control_transition_ack(lease_epoch, "rejected", reason="reset-failed")

        try:
            # Trusted authority reset owns the actual producer, even when Signal
            # already moved its Viewer index. Freeze it before any input/PC wait.
            relay = getattr(self, "relay_streamer", None)
            if relay is not None:
                self.relay_streamer = None
                await relay.stop()
                if not self._authority_matches(authority):
                    return
            reset = await self._reset_keyboard_lifecycle(data.get("reason") or "pending-reset")
            if not self._authority_matches(authority):
                return
            if not isinstance(reset, dict) or reset.get("status") != "applied":
                await reject()
                return
            # A fresh grant cannot inherit the previous owner's peer. Detach
            # resources before awaiting close, so old cleanup owns only old PC.
            if getattr(self, "pc", None) is not None:
                await self._close_peer_connection(reason="control-transition", reset_offer_state=True,
                                                  preserve_authority=True, reset_input=False)
                if not self._authority_matches(authority):
                    return
            if grant:
                binding = {
                    "viewerId": viewer_id,
                    "leaseId": lease_id if isinstance(lease_id, str) and len(lease_id) >= 16 else f"legacy-host-{lease_epoch}-{viewer_id}",
                    "leaseEpoch": lease_epoch,
                    "connectionGeneration": self._connection_generation,
                }
                accepted = await self._bind_input_authority(binding, authority)
                if not self._authority_matches(authority):
                    return
                if not accepted:
                    await reject()
                    return
                queue = getattr(self, '_input_admission', None)
                if queue is not None and not queue.resume():
                    await reject()
                    return
                # Reopening and publishing the binding form one no-await commit.
                self._active_input_binding = binding
            self.current_viewer_id = viewer_id if grant else None
            self._media_activity_binding = None
            self._control_operation = (lease_epoch, kind, "applied")
            await self._emit_control_transition_ack(lease_epoch, "applied")
        except Exception:
            await reject()

    async def _close_peer_for_recovery(self, closing_pc, *, timeout_ms=3000):
        """Request peer shutdown without blocking a reset/reconnect barrier.

        aiortc can wait on a dead ICE/DTLS/SCTP transport for tens of seconds.
        Recovery owns the detached peer after the synchronous references have
        been cleared, so the close task can finish in the background while the
        caller proceeds through the reset barrier. The task set contains only
        task handles and is drained when each close completes.
        """
        try:
            close_task = asyncio.create_task(closing_pc.close())
        except Exception:
            logger.warning("WRD_PEER_CLOSE_BACKGROUND_START_FAILED")
            return "failed"
        tasks = getattr(self, "_peer_close_tasks", None)
        if tasks is None:
            tasks = self._peer_close_tasks = set()
        tasks.add(close_task)

        def finish(task):
            tasks.discard(task)
            try:
                task.result()
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.warning("WRD_PEER_CLOSE_BACKGROUND_FAILED")

        close_task.add_done_callback(finish)
        try:
            await asyncio.wait_for(asyncio.shield(close_task), timeout=timeout_ms / 1000)
            return "returned"
        except asyncio.TimeoutError:
            logger.warning(
                "WRD_PEER_CLOSE_TIMEOUT timeoutMs=%s state=%s",
                timeout_ms,
                getattr(closing_pc, "connectionState", "unknown"),
            )
            return "timed-out"

    async def _close_peer_connection(self, reason="manual", reset_offer_state=False,
                                     preserve_authority=False, reset_input=True):
        closing_pc = getattr(self, "pc", None)
        closing_track = getattr(self, "screen_track", None)
        closing_sender = getattr(self, "video_sender", None)
        closing_channel = getattr(self, "_input_datachannel", None)
        closing_move_channel = getattr(self, "_input_move_datachannel", None)
        closing_candidates = getattr(self, "pending_candidates", None)
        closing_binding = getattr(self, "_active_input_binding", None)
        closing_epoch = (
            closing_binding.get("leaseEpoch")
            if isinstance(closing_binding, dict) else None
        )

        # Sequence and old-object presence belong to this invocation, before awaits.
        sequence = getattr(self, '_peer_cleanup_sequence', 0)
        if type(sequence) is not int or sequence < 0:
            sequence = 0
        self._peer_cleanup_sequence = min(sequence + 1, SEQUENCE_CAP)

        def observe(read):
            try:
                return read()
            except BaseException:
                # A diagnostic getter cannot replace an in-flight business error.
                return None

        def emit(cleanup_record):
            try:
                logger.info('WRD_PEER_CLEANUP %s', peer_cleanup_json(cleanup_record))
            except BaseException:
                # Only diagnostic emission fails open; business errors still propagate.
                pass

        record = PeerCleanupObservation(self._peer_cleanup_sequence, reason,
            peer_present=closing_pc is not None, track_present=closing_track is not None,
            sender_present=closing_sender is not None, now_ns=observe(time.monotonic_ns))
        emit(record.start_record())
        outcome, active_stage, authority = 'failed', None, None
        try:
            if not preserve_authority:
                self._advance_authority()
                self._active_input_binding = None
            # Remove ownership synchronously. A second cleanup must never await or
            # clear these detached objects on behalf of a newer grant.
            self.pc = None
            if getattr(self, "_input_datachannel", None) is closing_channel:
                self._input_datachannel = None
                self._input_datachannel_owner = None
            if getattr(self, "_input_move_datachannel", None) is closing_move_channel:
                self._input_move_datachannel = None
            if getattr(self, "screen_track", None) is closing_track:
                self.screen_track = None
            if getattr(self, "video_sender", None) is closing_sender:
                self.video_sender = None
            media_sender = getattr(self, "media_sender", None)
            if media_sender is not None and getattr(media_sender, "sender", None) is closing_sender:
                self.media_sender = None
                if callable(getattr(media_sender, "invalidate", None)):
                    media_sender.invalidate()
            capture_adapter = getattr(self, "capture_adapter", None)
            if capture_adapter is not None and getattr(capture_adapter, "track", None) is closing_track:
                self.capture_adapter = None
            if closing_track is not None and hasattr(closing_track, "set_suspended"):
                closing_track.set_suspended(True)
            self.pending_candidates = []
            if reset_offer_state:
                self.current_viewer_id = None
                self._offer_epoch = 0
            authority = self._capture_authority()
            if reset_input:
                record.stage('resetInput', 'running')
                active_stage = 'resetInput'
                reset_result = await self._reset_keyboard_lifecycle(reason, lease_epoch=closing_epoch)
                reset_status = reset_result.get('status') if type(reset_result) is dict else None
                record.stage('resetInput', 'returned', reset_status)
                active_stage = None
            else:
                record.stage('resetInput', 'not-requested')

            if closing_pc:
                record.stage('peerClose', 'running')
                active_stage = 'peerClose'
                # aiortc can wait indefinitely while an ICE/DTLS/SCTP transport
                # is already broken (observed in production as a 63s cleanup
                # blocking the control-transition ACK).  A control transition
                # must release the old authority within a bounded window so the
                # Signal reset barrier can complete.  Other teardown paths keep
                # their historical await semantics because they are the final
                # owner of the peer during shutdown.
                if reason in {'control-transition', 'signal-disconnect', 'viewer-disconnected'}:
                    recovery_close = getattr(self, '_close_peer_for_recovery', None)
                    if callable(recovery_close):
                        close_status = await recovery_close(closing_pc)
                    else:
                        # AST-only ordering fixtures extract this method without
                        # the production helper; preserve their fake close path.
                        await closing_pc.close()
                        close_status = 'returned'
                    record.stage('peerClose', close_status)
                    if close_status == 'timed-out':
                        record.peer_close_timeout(3000)
                else:
                    await closing_pc.close()
                    record.stage('peerClose', 'returned')
                active_stage = None
            if closing_track:
                record.stage('trackShutdown', 'running')
                active_stage = 'trackShutdown'
                await closing_track.shutdown()
                record.stage('trackShutdown', 'returned')
                active_stage = None
            owns_peer = self._authority_matches(authority) and self.pc is None
            if getattr(self, "screen_track", None) is closing_track:
                self.screen_track = None
            if getattr(self, "video_sender", None) is closing_sender:
                self.video_sender = None
            media_sender = getattr(self, "media_sender", None)
            if media_sender is not None and closing_sender is not None:
                bound_sender = getattr(media_sender, "sender", None)
                if bound_sender is closing_sender:
                    invalidate = getattr(media_sender, "invalidate", None)
                    if callable(invalidate):
                        invalidate()
            if getattr(self, "capture_adapter", None) is not None and closing_track is not None:
                if getattr(self.capture_adapter, "track", None) is closing_track:
                    self.capture_adapter = None

            # Drop recovery and trace references after the owner closes.  Keeping
            # these objects alive across a new offer retains old generation state
            # and makes task/resource leaks look like a control failure.
            if owns_peer:
                self._keyframe_recovery_state = {}
                self._frame_trace_context = None
                coordinator = getattr(self, "_media_apply_coordinator", None)
                if coordinator is not None:
                    coordinator.cancel_pending()

            if getattr(self, "pending_candidates", None) is closing_candidates:
                self.pending_candidates = []
            outcome = 'returned'
        except asyncio.CancelledError:
            outcome = 'cancelled'
            if active_stage is not None:
                record.stage(active_stage, 'cancelled')
            raise
        except BaseException:
            if active_stage is not None:
                record.stage(active_stage, 'failed')
            raise
        finally:
            # Read detached objects only. A newer authority cannot suppress this record.
            peer_state = observe(lambda: getattr(closing_pc, 'connectionState', None))
            track_facts = observe(lambda: closing_track.resource_snapshot())
            if type(track_facts) is not dict:
                track_facts = {}
            observations = {
                'peerConnectionClosed': peer_state == 'closed' if type(peer_state) is str else None,
                'captureThreadAlive': track_facts.get('captureThreadAlive'),
                'captureCloseState': track_facts.get('captureCloseState'),
                'captureShutdownJoin': track_facts.get('captureShutdownJoin'),
                'executorShutdownRequested': track_facts.get('executorShutdownRequested'),
                'authorityCurrent': observe(lambda: self._authority_matches(authority))
                    if authority is not None else None,
                'currentPeerPresent': observe(lambda: self.pc is not None),
            }
            emit(record.terminal(outcome, observe(time.monotonic_ns), observations))


    async def on_offer(self, data):
        viewer_id = data.get('viewerId')
        offer_epoch = data.get('epoch')  # None if old viewer doesn't send epoch
        logger.info(f"Received offer from viewer {viewer_id} epoch={offer_epoch}")

        # Serialize offer processing to prevent race conditions
        connection = getattr(self, "_signal_generation", 0)
        async with self._offer_lock:
            if connection != getattr(self, "_signal_generation", 0):
                return
            if not getattr(self, "_signal_ready", True):
                return
            active = getattr(self, "_active_input_binding", None)
            if isinstance(active, dict) and any(data.get(k) != active.get(k) for k in ("viewerId", "leaseId", "leaseEpoch")):
                return
            operation = getattr(self, "_control_operation", None)
            if operation and (operation[1:] != ("grant", "applied") or data.get("leaseEpoch") != operation[0]):
                return
            if not self._should_process_offer(viewer_id, offer_epoch):
                return
            offer_sequence = data.get("connectionAttemptSequence")
            if self._offer_attempt_is_stale(viewer_id, offer_sequence):
                logger.info(
                    "Ignoring stale offer attempt viewer=%s offerSequence=%s activeSequence=%s",
                    viewer_id,
                    offer_sequence,
                    (getattr(self, "_active_input_binding", None) or {}).get("connectionAttemptSequence"),
                )
                return

            if operation is None and isinstance(active, dict) and active.get("leaseEpoch"):
                self._control_operation = (active["leaseEpoch"], "grant", "applied")
            self._advance_authority()
            self._active_input_binding = None
            authority = self._capture_authority()
            offer_pc = None
            offer_track = None
            try:
                await self._close_peer_connection(reason="new-offer", reset_offer_state=False, preserve_authority=True)
                if not self._authority_matches(authority):
                    return

                lease_id = data.get("leaseId")
                lease_epoch = data.get("leaseEpoch")
                connection_attempt_id = data.get("connectionAttemptId")
                if isinstance(lease_id, str) and len(lease_id) >= 16 and isinstance(lease_epoch, int) and lease_epoch >= 1:
                    if not isinstance(connection_attempt_id, str) or not connection_attempt_id:
                        logger.warning("Ignoring offer without connectionAttemptId")
                        return
                    self._connection_generation = max(
                        int(getattr(self, "_connection_generation", 0) or 0) + 1,
                        int(data.get("connectionGeneration") or 0),
                    )
                    binding = {
                        "viewerId": viewer_id,
                        "leaseId": lease_id,
                        "leaseEpoch": lease_epoch,
                        "connectionGeneration": self._connection_generation,
                        "connectionAttemptId": connection_attempt_id,
                    }
                    coordinator = getattr(self, "_media_apply_coordinator", None)
                    if coordinator is None:
                        coordinator = self._media_apply_coordinator = MediaApplyCoordinator()
                    coordinator.bind_attempt(connection_attempt_id)
                    self._media_profile_sequence = 0
                    if isinstance(offer_sequence, int) and offer_sequence >= 1:
                        binding["connectionAttemptSequence"] = offer_sequence
                    accepted = await self._bind_input_authority(binding, authority)
                    if not self._authority_matches(authority):
                        return
                    if not accepted:
                        await self._reset_keyboard_lifecycle("desktop-binding-rejected", lease_epoch=binding["leaseEpoch"])
                        return
                    queue = getattr(self, '_input_admission', None)
                    if queue is not None and not queue.resume():
                        await self._reset_keyboard_lifecycle("desktop-binding-rejected", lease_epoch=binding["leaseEpoch"])
                        return
                    self._active_input_binding = binding
                    authority = self._capture_authority()
                    # New offer/attempt invalidates prior media activity progress.
                    self._media_activity_binding = {
                        "viewerId": viewer_id,
                        "connectionAttemptId": connection_attempt_id,
                        "generation": 0,
                        "state": "active",
                    }
                    if isinstance(offer_sequence, int) and offer_sequence >= 1:
                        self._media_activity_binding["connectionAttemptSequence"] = offer_sequence

                try:
                    offer_width = int(data.get("width") or 0)
                    offer_height = int(data.get("height") or 0)
                except (TypeError, ValueError):
                    offer_width = 0
                    offer_height = 0
                self._bind_session_presentation(data)

                # Create peer connection with session-scoped ICE (relay always allows TURN)
                network_mode = data.get("networkMode") or data.get("iceMode") or "auto"
                turn_server_id = (
                    data.get("turnServerId")
                    or data.get("turn_server_id")
                    or getattr(self, "_session_turn_server_id", None)
                )
                self._session_turn_server_id = str(turn_server_id or "").strip() or None
                config = RTCConfiguration(
                    iceServers=build_ice_servers(network_mode, self._session_turn_server_id,
                                                 getattr(self, "_session_turn_override", None))
                )
                offer_pc = RTCPeerConnection(configuration=config)
                offer_pc._wrd_owner = (viewer_id, lease_id, lease_epoch)
                if self._frame_trace_registry is not None:
                    self._frame_trace_registry.record_lab_pc_state(
                        identifier=f"host-pc-{id(offer_pc)}", state=str(offer_pc.connectionState),
                        width=int((self._user_resolution or {}).get("width", 0) or 0),
                        height=int((self._user_resolution or {}).get("height", 0) or 0),
                    )
                try:
                    session_caps = (self._host_turn_capability(self._session_turn_server_id)
                                    if hasattr(self, "_host_turn_capability")
                                    else get_host_turn_capability(self._session_turn_server_id))
                    session_caps["inputFrameCorrelationVersion"] = 1 if (globals().get("_rtp_observer_ready", False) and getattr(globals().get("_rtp_frame_observer"), "enabled", False)) else None
                    await self.sio.emit("host-capabilities", session_caps)
                except Exception as cap_err:
                    logger.warning("Failed to refresh host TURN capability after offer: %s", cap_err)

                if not self._authority_matches(authority):
                    return
                # Setup handlers BEFORE setting local description
                ice_complete = asyncio.Event()

                @offer_pc.on("icecandidate")
                async def on_icecandidate(candidate):
                    target_viewer = self.current_viewer_id if self.pc is offer_pc else None
                    if candidate and target_viewer:
                        if not should_emit_ice_candidate(network_mode, candidate.sdp):
                            logger.info(
                                "WRD_POLICY_INFO ice_candidate_dropped mode=%s sdp=%s",
                                network_mode,
                                (candidate.sdp or "")[:60],
                            )
                            return
                        logger.info(f"Host ICE: {candidate.sdp[:50]}...")
                        try:
                            await self.sio.emit('ice-candidate', {
                                'target': 'viewer',
                                'viewerId': target_viewer,
                                'candidate': {
                                    'candidate': candidate.sdp,
                                    'sdpMLineIndex': candidate.sdpMLineIndex,
                                    'sdpMid': candidate.sdpMid
                                }
                            })
                        except Exception as e:
                            logger.error(f"Failed to send ICE: {e}")

                @offer_pc.on("icegatheringstatechange")
                def on_icegatheringstatechange():
                    state = offer_pc.iceGatheringState
                    logger.info(f"ICE gathering: {state}")
                    if state == "complete":
                        ice_complete.set()

                @offer_pc.on("connectionstatechange")
                def on_connectionstatechange():
                    if self.pc is not offer_pc:
                        return
                    state = self.pc.connectionState
                    if self._frame_trace_registry is not None:
                        self._frame_trace_registry.record_lab_pc_state(
                            identifier=f"host-pc-{id(offer_pc)}", state=str(state),
                            width=int((self._user_resolution or {}).get("width", 0) or 0),
                            height=int((self._user_resolution or {}).get("height", 0) or 0),
                        )
                    logger.info(f"Connection: {state}")
                    if state == 'connected':
                        logger.info("WebRTC CONNECTED!")
                    elif state in ('failed', 'closed', 'disconnected'):
                        self._schedule_input_lifecycle(
                            self._reset_keyboard_lifecycle(f"webrtc-{state}", authority=self._capture_authority())
                        )
                        if state == 'failed':
                            logger.error("WebRTC FAILED")

                @offer_pc.on("iceconnectionstatechange")
                def on_iceconnectionstatechange():
                    if self.pc is not offer_pc:
                        return
                    logger.info(f"ICE connection: {self.pc.iceConnectionState}")

                @offer_pc.on("datachannel")
                def on_datachannel(channel):
                    if self.pc is not offer_pc:
                        return
                    logger.info("DataChannel received: label=%s id=%s", channel.label, channel.id)
                    binding = dict(self._active_input_binding or {})
                    if channel.label == "input":
                        self._input_datachannel = channel
                        self._input_datachannel_owner = (offer_pc, channel, *(binding.get(key) for key in (
                            "connectionAttemptId", "connectionAttemptSequence", "connectionGeneration")))
                    elif channel.label == "input-move":
                        self._input_move_datachannel = channel

                    @channel.on("close")
                    def on_close():
                        pc_state = self.pc.connectionState if self.pc else 'no-pc'
                        ice_state = self.pc.iceConnectionState if self.pc else 'no-pc'
                        logger.warning("DataChannel CLOSED: label=%s pc=%s ice=%s",
                                       channel.label, pc_state, ice_state)
                        self._handle_datachannel_close(channel)

                    @channel.on("message")
                    def on_message(message):
                        if channel.label not in ("input", "input-move"):
                            logger.debug("Ignoring message on datachannel %s", channel.label)
                            return
                        try:
                            if isinstance(message, bytes):
                                message = message.decode("utf-8")
                            data = json.loads(message)

                            # Handle clock sync request
                            if data.get("type") == "clock_sync_req":
                                v0 = data.get("v0", 0)
                                h0 = time.time()
                                h1 = time.time()
                                resp = {
                                    "type": "clock_sync_resp",
                                    "v0": v0,
                                    "h0": h0,
                                    "h1": h1,
                                }
                                channel.send(json.dumps(resp))
                                return

                            if data.get("type") == "loss_lab_selected_pair_request":
                                selected = self._lab_host_selected_pair()
                                if selected is not None:
                                    channel.send(json.dumps(selected))
                                return

                            if data.get("type") == "loss_lab_trace_begin":
                                epoch = data.get("epoch")
                                registry = self._frame_trace_registry
                                if not self._lab_loss_trace_enabled or registry is None:
                                    return
                                try:
                                    barrier = registry.begin_loss_lab_trace(epoch)
                                except ValueError:
                                    return
                                channel.send(json.dumps({"type": "loss_lab_trace_flush_ack", "schemaVersion": 1,
                                                         **barrier}))
                                return

                            bound = self._prepare_bound_datachannel_input(binding, data, channel=channel)
                            if bound is None:
                                if not self._input_is_keepalive(data):
                                    logger.warning("Ignoring unbound or stale DataChannel input")
                                return
                            self.on_input(bound)
                        except Exception as e:
                            self._emit_input_observation(
                                "host_input_rejected", {"transport": "datachannel"},
                                status="invalid-input", reason="invalid-envelope",
                            )
                            logger.error("DataChannel input parse error: %s", type(e).__name__)

                # Add video track
                policy = self._h264_policy_provider.current_policy()
                frame_trace_context = self._frame_trace_context_for_policy(policy)
                offer_track = self._create_screen_track(frame_trace_context)
                # The track is constructed before the offer sender owns the
                # policy context. Bind the same immutable context explicitly;
                # otherwise the Encoder/RTP observer can see a trace context
                # while the Track never registers capture frames.
                offer_track._frame_trace_context = frame_trace_context
                offer_track._host_ref = self
                offer_sender = offer_pc.addTrack(offer_track)
                offer_sender._wrd_h264_policy = policy
                offer_sender._wrd_frame_trace_context = frame_trace_context
                offer_sender._wrd_input_frame_host = self
                offer_media_sender = MediaSenderAdapter()
                offer_media_sender.bind(offer_sender, offer_track, pc=offer_pc)
                self._prefer_h264_transceivers(offer_pc)
                logger.info("Added video track")

                # Process offer - replace mDNS with localhost
                offer_data = data.get('offer')
                if not offer_data or 'sdp' not in offer_data:
                    logger.error("Invalid offer: missing 'offer' or 'sdp' field")
                    return
                offer_sdp = offer_data['sdp']
                offer_sdp = re.sub(r'[a-f0-9-]+\.local', '127.0.0.1', offer_sdp)
                self._log_video_codecs("viewer-offer", offer_sdp)

                await offer_pc.setRemoteDescription(
                    RTCSessionDescription(sdp=offer_sdp, type=offer_data['type'])
                )
                if not self._authority_matches(authority):
                    return
                logger.info("Set remote description")

                # Create answer
                answer = await offer_pc.createAnswer()
                if not self._authority_matches(authority):
                    return
                await offer_pc.setLocalDescription(answer)
                if not self._authority_matches(authority):
                    return
                logger.info("Set local description")
                local_description = offer_pc.localDescription or answer
                if not (local_description and hasattr(local_description, 'sdp')):
                    logger.warning("localDescription is None after setLocalDescription")

                # Wait for ICE gathering to complete
                try:
                    await asyncio.wait_for(ice_complete.wait(), timeout=5.0)
                    logger.info("ICE gathering complete")
                except asyncio.TimeoutError:
                    logger.warning("ICE gathering timeout")

                if not self._authority_matches(authority):
                    return
                # Send answer with ICE candidates included (relay mode filters non-relay)
                local_description = offer_pc.localDescription or answer
                answer_sdp = filter_sdp_ice_candidates(
                    network_mode,
                    local_description.sdp if local_description else "",
                )
                if answer_sdp:
                    self._log_video_codecs("host-answer", answer_sdp)
                if getattr(self, "_media_activity_suspended", False):
                    if hasattr(offer_track, "set_suspended"):
                        offer_track.set_suspended(True)
                    offer_media_sender.suspend()
                self.pc = offer_pc
                self.screen_track = offer_track
                self.video_sender = offer_sender
                self.media_sender = offer_media_sender
                self.capture_adapter = CaptureAdapter(track=offer_track)
                self._frame_trace_context = frame_trace_context
                await self.sio.emit('answer', {
                    'answer': {
                        'type': local_description.type,
                        'sdp': answer_sdp
                    },
                    'viewerId': self.current_viewer_id
                })
                logger.info("Sent answer")

                # Process any pending candidates received before PC was ready
                if not self._authority_matches(authority):
                    return
                for cand in self.pending_candidates:
                    await self._add_ice_candidate(cand)
                    if not self._authority_matches(authority):
                        return
                self.pending_candidates = []

            except Exception as e:
                logger.error(f"Error in on_offer: {e}", exc_info=True)
            finally:
                if offer_pc is not None and self.pc is not offer_pc:
                    await offer_pc.close()
                    if offer_track is not None:
                        await offer_track.shutdown()

    async def on_ice_candidate(self, data):
        candidate_viewer_id = data.get('from')
        if (
            candidate_viewer_id
            and self.current_viewer_id
            and candidate_viewer_id != self.current_viewer_id
        ):
            logger.warning(
                "Ignoring ICE from stale viewer %s (current=%s)",
                candidate_viewer_id,
                self.current_viewer_id,
            )
            return

        candidate = data.get('candidate', {})
        candidate_str = candidate.get('candidate', '')

        if not candidate_str:
            logger.debug("Null ICE candidate (end of candidates)")
            return

        logger.info(f"Received ICE from viewer: {candidate_str[:60]}...")

        if not self.pc:
            logger.warning("PC not ready, buffering candidate")
            self.pending_candidates.append(candidate)
            return

        await self._add_ice_candidate(candidate)

    async def _add_ice_candidate(self, candidate):
        try:
            parsed = parse_ice_candidate(candidate.get('candidate', ''))
            if not parsed:
                return

            from aiortc import RTCIceCandidate
            ice_candidate = RTCIceCandidate(
                foundation=parsed['foundation'],
                component=parsed['component'],
                protocol=parsed['protocol'],
                priority=parsed['priority'],
                ip=parsed['ip'],
                port=parsed['port'],
                type=parsed['type'],
                relatedAddress=parsed.get('relatedAddress'),
                relatedPort=parsed.get('relatedPort'),
                sdpMid=candidate.get('sdpMid', '0'),
                sdpMLineIndex=candidate.get('sdpMLineIndex', 0)
            )
            await self.pc.addIceCandidate(ice_candidate)
            logger.info(f"Added ICE: {parsed['ip']}:{parsed['port']}")
        except Exception as e:
            logger.error(f"Failed to add ICE: {e}")

    async def on_diagnostic(self, data):
        """Handle diagnostic logs from viewer"""
        try:
            logs = data.get('logs', [])
            ua = data.get('userAgent', 'unknown')
            screen = data.get('screen', 'unknown')
            trigger = data.get('trigger', 'manual')
            reason = data.get('reason') or '-'
            network = data.get('network') or {}
            schema_version = int(data.get('schemaVersion') or 0)
            self._last_diag_network = network
            candidate_summary = network.get('candidateSummary') or {}
            selected_candidate_pair = (
                data.get('selectedCandidatePair')
                or network.get('selectedCandidatePair')
                or {}
            )
            pc_state = data.get('pc') or network.get('pc') or {}
            ice_state = data.get('ice') or network.get('ice') or {}
            candidate = (
                data.get('candidate')
                or network.get('lastCandidateType')
                or data.get('selectedCandidateType')
                or '-'
            )
            verbose_diagnostics = os.environ.get("WRD_HOST_VERBOSE_DIAGNOSTICS", "0") == "1"
            emit_host_event(
                logger,
                event="host_viewer_diagnostic_summary",
                message="Viewer diagnostic received by host",
                correlation={
                    "browserSessionId": data.get("browserSessionId"),
                    "connectionAttemptId": data.get("connectionAttemptId"),
                },
                meta={
                    "userAgent": ua,
                    "screen": screen,
                    "trigger": trigger,
                    "reason": reason,
                    "logCount": len(logs),
                    "networkMode": network.get("networkMode", "-"),
                    "turnConfigured": network.get("turnConfigured", False),
                    "turnStatus": network.get("turnStatus", "unknown"),
                },
            )
            if schema_version == 2:
                logger.info(
                    "WRD_STUN_FAILURE connectionAttemptId=%s failureCategory=%s candidateSummary=%s selectedCandidatePair=%s pc=%s ice=%s candidate=%s",
                    data.get('connectionAttemptId') or '-',
                    data.get('failureCategory') or '-',
                    format_diag_value(data.get('candidateSummary') or candidate_summary),
                    format_diag_value(selected_candidate_pair),
                    format_diag_value(pc_state),
                    format_diag_value(ice_state),
                    format_diag_value(candidate),
                )
            logger.info(
                "WRD_FAILURE_DIAG trigger=%s reason=%s mode=%s turn=%s/%s pc=%s ice=%s candidate=%s selectedCandidatePair=%s local=%s remote=%s",
                trigger,
                reason,
                network.get('networkMode', '-'),
                network.get('turnConfigured', False),
                network.get('turnStatus', 'unknown'),
                (network.get('pc') or {}).get('connectionState', '-'),
                (network.get('pc') or {}).get('iceConnectionState', '-'),
                network.get('lastCandidateType', '-'),
                format_diag_value(selected_candidate_pair),
                candidate_summary.get('local', {}),
                candidate_summary.get('remote', {}),
            )
            if verbose_diagnostics:
                logger.info("=== DIAGNOSTIC LOGS FROM VIEWER ===")
                logger.info(f"User-Agent: {ua}")
                logger.info(f"Screen: {screen}")
                for line in logs:
                    if isinstance(line, dict):
                        logger.info("[VIEWER] %s", json.dumps(line, ensure_ascii=True, sort_keys=True))
                    else:
                        logger.info(f"[VIEWER] {line}")
                logger.info(f"=== END DIAGNOSTIC LOGS ({len(logs)} lines) ===")
        except Exception as e:
            logger.error(f"Error handling diagnostic logs: {e}")

    async def on_viewer_stats(self, data):
        """Handle periodic WebRTC stats from viewer."""
        try:
            def nullable_latency(value):
                return value if (isinstance(value, (int, float)) and not isinstance(value, bool)
                                 and value >= 0 and (isinstance(value, int) or math.isfinite(value))) else None

            rtt_ms = nullable_latency(data.get("rttMs"))
            jitter_buffer_ms = nullable_latency(data.get("jitterBufferMs"))
            logger.info(
                "VIEWER_STATS viewer=%s codec=%s fps=%.1f rtt=%sms jitter_buffer=%sms decoded=%s received=%s lost=%s dropped=%s packets=%s nack=%s pli=%s fir=%s freeze=%s candidate=%s bytes=%.2fMB",
                data.get("viewerId", "-"),
                data.get("codec") or "unknown",
                float(data.get("fps") or 0),
                rtt_ms if rtt_ms is not None else "null",
                jitter_buffer_ms if jitter_buffer_ms is not None else "null",
                data.get("framesDecoded", 0),
                data.get("framesReceived", 0),
                data.get("packetsLost", 0),
                data.get("framesDropped", 0),
                data.get("packetsReceived", 0),
                data.get("nackCount", 0),
                data.get("pliCount", 0),
                data.get("firCount", 0),
                data.get("freezeCount", 0),
                data.get("selectedCandidateType") or "unknown",
                float(data.get("bytesReceived") or 0) / 1024 / 1024,
            )
            logger.info(
                "WRD_VIEWER_SUMMARY viewer=%s candidate=%s fps=%.1f rtt=%s mode=%s turn=%s/%s",
                data.get("viewerId", "-"),
                data.get("selectedCandidateType") or "unknown",
                float(data.get("fps") or 0),
                rtt_ms if rtt_ms is not None else "null",
                (self._last_diag_network or {}).get("networkMode", "-"),
                (self._last_diag_network or {}).get("turnConfigured", False),
                (self._last_diag_network or {}).get("turnStatus", "unknown"),
            )
            fps = float(data.get("derivedFps", data.get("fps")) or 0)
            received = int(data.get("receivedDelta", data.get("framesReceived")) or 0)
            decoded = int(data.get("decodedDelta", data.get("framesDecoded")) or 0)
            warmup = data.get("warmup") is True
            suppressed = data.get("mediaHealthSuppressed") is True
            recovery_admitted = self._has_exact_recovery_identity(data)
            # A live media session has a policy intent. Do not allow a
            # legacy/unbound telemetry envelope to advance its stall counter
            # or recovery state: Signal cannot safely distinguish delayed A
            # telemetry from B after a rebind without this correlation.
            if getattr(self, "_h264_policy_provider", None) is not None and not recovery_admitted:
                return
            if not warmup and not suppressed and decoded == 0 and received > 0:
                count = int(getattr(self, "_stall_sample_count", 0) or 0) + 1
                self._stall_sample_count = count
                if count % 5 == 0:
                    logger.info(
                        "WRD_STALL_SAMPLE count=%s received=%s decoded=%s dropped=%s packets=%s nack=%s pli=%s fir=%s freeze=%s viewer=%s",
                        count,
                        received,
                        decoded,
                        int(data.get("framesDropped") or 0),
                        int(data.get("packetsReceived") or 0),
                        int(data.get("nackCount") or 0),
                        int(data.get("pliCount") or 0),
                        int(data.get("firCount") or 0),
                        int(data.get("freezeCount") or 0),
                        data.get("viewerId", "-"),
                    )
            else:
                self._stall_sample_count = 0
            if not warmup and not suppressed and recovery_admitted:
                self._observe_decoder_stall(data, received=received, decoded=decoded)
        except Exception as e:
            logger.error(f"Error handling viewer stats: {e}")

    def _locked_user_size(self):
        """Return user presentation width/height for Quality Lock."""
        user = getattr(self, "_user_resolution", None) or {}
        width = int(user.get("width") or 0)
        height = int(user.get("height") or 0)
        if width > 0 and height > 0:
            return width, height
        current = getattr(self, "media_profile", None) or {}
        return (
            int(current.get("width") or MEDIA_PROFILE_DEFAULT["width"]),
            int(current.get("height") or MEDIA_PROFILE_DEFAULT["height"]),
        )

    def _set_user_resolution(self, width, height):
        width = clamp_int(width, 320, 1920, MEDIA_PROFILE_DEFAULT["width"])
        height = clamp_int(height, 180, 1080, MEDIA_PROFILE_DEFAULT["height"])
        self._user_resolution = {"width": width, "height": height}
        profile = getattr(self, "media_profile", None)
        if isinstance(profile, dict):
            profile["width"] = width
            profile["height"] = height
        return width, height

    def _bind_session_presentation(self, data):
        width = clamp_int(data.get("width"), 320, 1920, MEDIA_PROFILE_DEFAULT["width"])
        height = clamp_int(data.get("height"), 180, 1080, MEDIA_PROFILE_DEFAULT["height"])
        prev = dict(getattr(self, "_user_resolution", None) or {})
        adopted = self._set_user_resolution(width, height)
        attempt_id = data.get("connectionAttemptId")
        if not isinstance(attempt_id, str) or not attempt_id:
            raise ValueError("connectionAttemptId is required before binding H.264 session policy")
        provider = getattr(self, "_h264_policy_provider", None)
        if provider is None:
            selection = getattr(self, "_policy_selection", None)
            provider = H264SessionPolicyProvider(
                resolver=selection.resolver if selection is not None else resolve_h264_policy
            )
            self._h264_policy_provider = provider
        provider.bind_attempt(attempt_id)
        generation = int(data.get("connectionAttemptSequence") or getattr(self, "_connection_generation", 0) or 0)
        policy_update = provider.publish(
            MediaSessionIntent(
                connection_attempt_id=attempt_id,
                generation=generation,
                path=data.get("networkMode") or data.get("iceMode") or "auto",
                width=adopted[0],
                height=adopted[1],
                target_fps=int((getattr(self, "media_profile", None) or {}).get("target_fps") or 20),
                requested_bitrate_bps=0,
                profile_sequence=0,
            ),
            getattr(getattr(self, "_policy_selection", None), "policy_id", None)
            or getattr(self, "_h264_policy_version", None)
            or policy_version_from_environment(),
        )
        if not policy_update.accepted or policy_update.policy is None:
            raise ValueError(f"failed to publish H.264 policy: {policy_update.reason}")
        policy = policy_update.policy
        emit_host_event(
            logger,
            event="host_session_presentation",
            message="Session presentation bound",
            correlation={"connectionAttemptId": data.get("connectionAttemptId")},
            meta={
                "width": adopted[0],
                "height": adopted[1],
                "networkMode": data.get("networkMode") or data.get("iceMode"),
                "previousUserResolution": prev,
                "adopted": True,
                "path": data.get("networkMode") or data.get("iceMode"),
                "policyId": policy.policy_id,
                "codec": policy.codec_name,
            },
        )
        logger.info(
            "WRD_SESSION_PRESENTATION size=%sx%s path=%s previous=%s adopted=true attempt=%s policy=%s codec=%s periodicIdrFrames=%s",
            adopted[0], adopted[1],
            data.get("networkMode") or "-",
            prev,
            attempt_id,
            policy.policy_id,
            policy.codec_name,
            policy.periodic_idr_frames,
        )
        return adopted

    def _keyframe_recovery_key(self, connection_attempt_id=None, generation=None):
        current = getattr(getattr(self, "_h264_policy_provider", None), "current", lambda: None)()
        intent = getattr(current, "intent", None)
        attempt = connection_attempt_id or getattr(intent, "connection_attempt_id", "") or "-"
        resolved_generation = generation if isinstance(generation, int) and generation >= 0 else getattr(intent, "generation", 0)
        return str(attempt), int(resolved_generation or 0)

    def _has_exact_recovery_identity(self, data):
        if not isinstance(data, dict):
            return False
        current = getattr(getattr(self, "_h264_policy_provider", None), "current", lambda: None)()
        intent = getattr(current, "intent", None)
        attempt = data.get("connectionAttemptId")
        generation = data.get("generation")
        sequence = data.get("connectionAttemptSequence")
        return bool(
            intent is not None
            and isinstance(attempt, str)
            and attempt
            and isinstance(generation, int)
            and generation >= 1
            and isinstance(sequence, int)
            and sequence == generation
            and attempt == intent.connection_attempt_id
            and generation == intent.generation
        )

    def _keyframe_state(self, connection_attempt_id=None, generation=None):
        key = self._keyframe_recovery_key(connection_attempt_id, generation)
        states = getattr(self, "_keyframe_recovery_state", None)
        if not isinstance(states, dict):
            states = {}
            self._keyframe_recovery_state = states
        return key, states.setdefault(key, {
            "last_request_at": 0.0,
            "idr_requested": False,
            "post_idr_stall_samples": 0,
            "decoder_refresh_used": False,
            "next_request_sequence": 0,
            "active_request_sequence": None,
            "ack_consumed": False,
        })

    def _request_keyframe(self, reason="media-stalled", viewer_id="-", connection_attempt_id=None, generation=None, request_sequence=None):
        """Request one keyframe per current attempt/generation cooldown."""
        now = time.monotonic()
        key, state = self._keyframe_state(connection_attempt_id, generation)
        last = float(state.get("last_request_at", 0.0) or 0.0)
        reason_s = str(reason or "media-stalled")[:80]
        viewer_s = str(viewer_id or "-")[:64]
        if now - last < 1.0:
            logger.debug(
                "WRD_KEYFRAME rate-limited reason=%s viewer=%s",
                reason_s,
                viewer_s,
            )
            return False
        state["last_request_at"] = now
        state["idr_requested"] = False
        state["post_idr_stall_samples"] = 0
        if not isinstance(request_sequence, int) or request_sequence < 1:
            request_sequence = int(state.get("next_request_sequence", 0) or 0) + 1
        state["next_request_sequence"] = max(int(state.get("next_request_sequence", 0) or 0), request_sequence)
        state["active_request_sequence"] = request_sequence
        state["ack_consumed"] = False
        self._last_keyframe_request_at = now
        ok = False
        media_sender = getattr(self, "media_sender", None)
        if media_sender is not None and hasattr(media_sender, "request_keyframe"):
            try:
                ok = bool(media_sender.request_keyframe())
            except Exception as exc:
                logger.debug("media_sender keyframe failed: %s", type(exc).__name__)
                ok = False
        if not ok:
            try:
                ok = bool(AiortcMediaSender(getattr(self, "video_sender", None)).request_keyframe())
            except Exception as exc:
                logger.debug("video_sender keyframe failed: %s", type(exc).__name__)
                ok = False
        if ok:
            encoder = self._video_encoder()
            note = getattr(encoder, "note_keyframe_request", None)
            if callable(note):
                note(reason_s, key[0], key[1], request_sequence)
            state["idr_requested"] = True
        logger.info(
            "WRD_KEYFRAME requested=true emitted=%s reason=%s viewer=%s attempt=%s generation=%s codec=%s gop=%s size=%sx%s",
            "pending" if ok else "false",
            reason_s,
            viewer_s,
            key[0],
            key[1],
            getattr(getattr(self, "media_sender", None), "codec_name", "-"),
            (
                getattr(
                    (getattr(self, "_h264_policy_provider", None) or H264SessionPolicyProvider()).current_policy(),
                    "periodic_idr_frames",
                    "-",
                )
            ),
            (self._user_resolution or {}).get("width"),
            (self._user_resolution or {}).get("height"),
        )
        return ok

    def on_request_keyframe(self, data):
        """Handle viewer continuity keyframe request (lease checked by signal)."""
        try:
            payload = data if isinstance(data, dict) else {}
            reason = payload.get("reason", "media-stalled")
            viewer_id = payload.get("viewerId", "-")
            current = getattr(getattr(self, "_h264_policy_provider", None), "current", lambda: None)()
            intent = getattr(current, "intent", None)
            attempt = payload.get("connectionAttemptId")
            generation = payload.get("generation")
            connection_attempt_sequence = payload.get("connectionAttemptSequence")
            request_sequence = payload.get("requestSequence")
            if (
                intent is None
                or not isinstance(attempt, str)
                or not attempt
                or not isinstance(generation, int)
                or generation < 1
                or not isinstance(connection_attempt_sequence, int)
                or connection_attempt_sequence != generation
                or not isinstance(request_sequence, int)
                or request_sequence < 1
                or attempt != intent.connection_attempt_id
                or generation != intent.generation
            ):
                logger.info("Ignoring stale keyframe request attempt=%s generation=%s", attempt, generation)
                return
            self._request_keyframe(
                reason=reason,
                viewer_id=viewer_id,
                connection_attempt_id=attempt,
                generation=generation,
                request_sequence=request_sequence,
            )
        except Exception as e:
            logger.error(f"Error handling request-keyframe: {e}")

    async def on_resolution_change(self, data):
        """Reject the legacy unprofiled presentation write.

        Resolution changes alter the relay bitrate envelope.  The former
        event has no profile sequence and therefore cannot safely mutate the
        session policy alongside the capture size.  Current Viewers submit a
        media-profile-change, which Signal sequences and this Host admits.
        """
        payload = data if isinstance(data, dict) else {}
        logger.info(
            "Ignoring deprecated unprofiled resolution change viewer=%s; media profile required",
            payload.get("viewerId", "-"),
        )

    def _admit_media_profile_change(self, payload, candidate_intent, next_profile):
        """Fail closed before any profile, capture, or encoder mutation."""
        provider = getattr(self, "_h264_policy_provider", None)
        current = provider.current() if provider is not None else None
        if current is None or current.intent is None or not current.accepted:
            logger.info("Ignoring media profile without a published H.264 policy")
            return None
        intent = current.intent
        sequence = payload.get("profileSequence")
        if (
            payload.get("connectionAttemptId") != intent.connection_attempt_id
            or payload.get("generation") != intent.generation
            or type(sequence) is not int
            or sequence < 1
            or sequence > 9007199254740991
        ):
            logger.info("Ignoring media profile with invalid session identity")
            return None
        binding = getattr(self, "_active_input_binding", None)
        bound_viewer = binding.get("viewerId") if isinstance(binding, dict) else None
        expected_viewer = bound_viewer if isinstance(bound_viewer, str) else getattr(self, "current_viewer_id", None)
        if isinstance(expected_viewer, str) and expected_viewer and payload.get("viewerId") != expected_viewer:
            logger.info("Ignoring media profile from non-active viewer")
            return None
        if isinstance(binding, dict):
            bound_attempt = binding.get("connectionAttemptId")
            if not isinstance(bound_attempt, str) or bound_attempt != intent.connection_attempt_id:
                logger.info("Ignoring media profile with inactive attempt binding")
                return None
        if sequence < intent.profile_sequence:
            logger.info("Ignoring media profile with stale profile sequence")
            return None
        if sequence == intent.profile_sequence:
            profile_same = all(
                (getattr(self, "media_profile", None) or {}).get(key) == next_profile.get(key)
                for key in ("profile", "width", "height", "target_fps", "video_bitrate_kbps")
            )
            if candidate_intent != intent or not profile_same:
                logger.info("Ignoring conflicting media profile replay")
                return None
        return current

    def on_media_profile_change(self, data):
        """Apply adaptive media profile requested by the active viewer."""
        try:
            payload = data if isinstance(data, dict) else {}
            policy_provider = getattr(self, "_h264_policy_provider", None)
            allowed_profiles = {"high", "medium", "low", "survival"}
            profile = payload.get("profile") if payload.get("profile") in allowed_profiles else "medium"
            # Quality Lock default: missing adaptiveResolution means false.
            adaptive_resolution = payload.get("adaptiveResolution") is True
            requested_width = clamp_int(payload.get("width"), 320, 1920, 960)
            requested_height = clamp_int(payload.get("height"), 180, 1080, 540)
            current = dict(getattr(self, "media_profile", None) or {})
            if adaptive_resolution:
                width, height = requested_width, requested_height
            else:
                if is_lock_rejected_size(requested_width, requested_height):
                    width, height = self._locked_user_size()
                    logger.info(
                        "WRD_MEDIA_PROFILE size locked user=%sx%s requested=%sx%s viewer=%s adaptiveResolution=%s",
                        width,
                        height,
                        requested_width,
                        requested_height,
                        payload.get("viewerId", "-"),
                        adaptive_resolution,
                    )
                elif (requested_width, requested_height) in PRESENTATION_RUNGS:
                    width, height = requested_width, requested_height
                else:
                    width, height = self._locked_user_size()
                    if requested_width != width or requested_height != height:
                        logger.info(
                            "WRD_MEDIA_PROFILE size locked user=%sx%s requested=%sx%s viewer=%s adaptiveResolution=%s",
                            width,
                            height,
                            requested_width,
                            requested_height,
                            payload.get("viewerId", "-"),
                            adaptive_resolution,
                        )
            next_profile = {
                "profile": profile,
                "width": width,
                "height": height,
                "target_fps": clamp_int(payload.get("targetFps"), 5, 30, 15),
                "video_bitrate_kbps": clamp_int(payload.get("videoBitrateKbps"), 250, 5000, 1400),
            }
            current_policy = policy_provider.current() if policy_provider is not None else None
            current_intent = current_policy.intent if current_policy is not None else None
            candidate_intent = MediaSessionIntent(
                connection_attempt_id=current_intent.connection_attempt_id if current_intent else "",
                generation=current_intent.generation if current_intent else -1,
                path=current_intent.path if current_intent else "",
                width=width,
                height=height,
                target_fps=next_profile["target_fps"],
                requested_bitrate_bps=next_profile["video_bitrate_kbps"] * 1000,
                profile_sequence=payload.get("profileSequence", 0),
            )
            current_policy = self._admit_media_profile_change(payload, candidate_intent, next_profile)
            if current_policy is None:
                return
            refreshed = policy_provider.refresh_profile(
                candidate_intent,
                getattr(getattr(self, "_policy_selection", None), "policy_id", None)
                or getattr(self, "_h264_policy_version", None)
                or policy_version_from_environment(),
            )
            if not refreshed.accepted:
                logger.info("Ignoring media profile rejected by H.264 policy: %s", refreshed.reason)
                return
            same = (
                current.get("profile") == next_profile["profile"]
                and int(current.get("width") or 0) == next_profile["width"]
                and int(current.get("height") or 0) == next_profile["height"]
                and int(current.get("target_fps") or 0) == next_profile["target_fps"]
                and int(current.get("video_bitrate_kbps") or 0) == next_profile["video_bitrate_kbps"]
            )
            continuity_action = payload.get("continuityAction")
            viewer_id = payload.get("viewerId", "-")
            reason = str(payload.get("reason", "quality"))[:80]
            if same:
                logger.debug(
                    "WRD_MEDIA_PROFILE unchanged viewer=%s profile=%s reason=%s",
                    viewer_id,
                    next_profile["profile"],
                    reason,
                )
                if continuity_action == "keyframe":
                    self._request_keyframe(reason=reason or "keyframe", viewer_id=viewer_id)
                return
            if adaptive_resolution or (requested_width, requested_height) in PRESENTATION_RUNGS:
                self._set_user_resolution(width, height)
            self.media_profile = next_profile
            self._media_profile_sequence = int(payload.get("profileSequence") or 0)
            logger.info(
                "WRD_MEDIA_PROFILE viewer=%s profile=%s size=%sx%s fps=%s bitrate_kbps=%s reason=%s adaptiveResolution=%s",
                viewer_id,
                next_profile["profile"],
                next_profile["width"],
                next_profile["height"],
                next_profile["target_fps"],
                next_profile["video_bitrate_kbps"],
                reason,
                adaptive_resolution,
            )
            if self.screen_track and hasattr(self.screen_track, "apply_media_profile"):
                apply_result = self.screen_track.apply_media_profile(next_profile) or {}
            else:
                apply_result = {}
            bitrate_kbps = int(next_profile["video_bitrate_kbps"])
            encoder_reopen = bool(apply_result.get("sizeChanged"))
            bitrate_result = self._apply_encoder_bitrate_kbps(
                bitrate_kbps,
                policy=refreshed.policy if current_policy is not None else None,
            )
            logger.info(
                "WRD_ENCODER_RATE requested=%s clamped=%s effective=%s applied=%s applyMode=%s reopenRequired=%s encoderReopen=%s size=%sx%s",
                bitrate_kbps,
                bitrate_result["clamped"] // 1000,
                bitrate_result["effective"],
                bitrate_result["applied"],
                bitrate_result["applyMode"],
                bitrate_result["reopenRequired"],
                encoder_reopen,
                next_profile["width"],
                next_profile["height"],
            )
            if continuity_action == "keyframe":
                self._request_keyframe(reason=reason or "keyframe", viewer_id=viewer_id)
        except Exception as e:
            logger.error(f"Error handling media profile change: {e}")

    def _video_encoder(self):
        sender = getattr(self, "video_sender", None)
        if sender is None:
            return None
        encoder = getattr(sender, "_encoder", None)
        if encoder is None:
            encoder = getattr(sender, "_RTCRtpSender__encoder", None)
        return encoder

    def _observe_decoder_stall(self, data, *, received, decoded):
        """Escalate an admitted decoder stall only after an IDR has been observed."""
        if not self._has_exact_recovery_identity(data):
            return False
        if decoded > 0:
            _key, state = self._keyframe_state(
                data.get("connectionAttemptId"), data.get("connectionAttemptSequence"),
            )
            state["idr_requested"] = False
            state["post_idr_stall_samples"] = 0
            state["decoder_refresh_used"] = False
            return False
        if received <= 0:
            return False
        key, state = self._keyframe_state(
            data.get("connectionAttemptId"), data.get("connectionAttemptSequence"),
        )
        if not state.get("idr_requested"):
            self._request_keyframe(
                reason="decoder-stalled",
                viewer_id=data.get("viewerId", "-"),
                connection_attempt_id=key[0],
                generation=key[1],
            )
            return False
        encoder = self._video_encoder()
        expected_ack = (key[0], key[1], state.get("active_request_sequence"))
        if getattr(encoder, "last_keyframe_request_ack", None) != expected_ack or state.get("decoder_refresh_used"):
            return False
        state["ack_consumed"] = True
        state["post_idr_stall_samples"] = int(state.get("post_idr_stall_samples", 0) or 0) + 1
        if state["post_idr_stall_samples"] < 2:
            return False
        refresh = getattr(encoder, "request_decoder_refresh", None)
        if callable(refresh) and refresh():
            state["decoder_refresh_used"] = True
            return True
        return False

    def _refresh_decoder_on_stall(self, data):
        """Compatibility entrypoint for the IDR-gated decoder-stall state machine."""
        try:
            received = int(data.get("receivedDelta", data.get("framesReceived")) or 0)
            decoded = int(data.get("decodedDelta", data.get("framesDecoded")) or 0)
        except (TypeError, ValueError):
            return False
        if data.get("warmup") is True or data.get("mediaHealthSuppressed") is True:
            return False
        if not self._has_exact_recovery_identity(data):
            return False
        return self._observe_decoder_stall(data, received=received, decoded=decoded)

    def _on_media_policy_applied(self, identity, encoder=None):
        """Advance media-apply state after the encoder opens the policy.

        Requests are admitted earlier, but the coordinator is intentionally
        not advanced until ``H264VideoToolboxEncoder`` has created the codec
        while encoding a real first frame.  This keeps stale/reopened policy
        requests from being reported as applied before media exists.
        """
        coordinator = getattr(self, "_media_apply_coordinator", None)
        if coordinator is None:
            return False
        applied = coordinator.mark_applied(identity)
        if applied:
            logger.info(
                "WRD_MEDIA_APPLY decision=applied source=codec-open attempt=%s generation=%s fingerprint=%s",
                identity.attempt_id,
                identity.generation,
                identity.fingerprint,
            )
        else:
            logger.warning(
                "WRD_MEDIA_APPLY decision=apply-mismatch source=codec-open attempt=%s generation=%s fingerprint=%s",
                getattr(identity, "attempt_id", ""),
                getattr(identity, "generation", 0),
                getattr(identity, "fingerprint", ""),
            )
        return applied

    def _request_measured_media_policy(self, intent):
        """Dormant adaptive adapter; explicit profile/startup paths stay separate.

        Local qualification and immutable identity are checked before the
        existing coordinator is asked to stage anything. Staging is not an ACK
        of application; codec-open remains the sole media-apply completion.
        Capture intent/FPS/generation are never optimistically changed here.
        """
        authority = self._capture_authority()
        binding = getattr(self, "_active_input_binding", None)
        coordinator = getattr(self, "_media_apply_coordinator", None)
        # Unlike startup/explicit profile admission, an adaptive request has no
        # authority to bind an attempt. Reject before the legacy helper can
        # rebind and clear work owned by a newer C authority.
        if (not isinstance(binding, dict)
                or not isinstance(binding.get("viewerId"), str) or not binding["viewerId"]
                or binding["viewerId"] != getattr(self, "current_viewer_id", None)
                or not isinstance(binding.get("leaseId"), str) or not binding["leaseId"]
                or type(binding.get("leaseEpoch")) is not int or binding["leaseEpoch"] < 1
                or binding.get("connectionAttemptId") != intent.connection_attempt_id
                or type(binding.get("connectionAttemptSequence")) is not int
                or binding["connectionAttemptSequence"] != intent.generation
                or type(binding.get("connectionGeneration")) is not int
                or binding["connectionGeneration"] < 1
                or binding["connectionGeneration"] != getattr(self, "_connection_generation", None)
                or coordinator is None or coordinator._attempt_id != intent.connection_attempt_id):
            return {"applied": False, "reason": "adaptive-authority-mismatch"}
        for existing in (coordinator.pending, coordinator.current):
            if existing is not None and (
                    existing.attempt_id != intent.connection_attempt_id
                    or existing.generation > intent.generation
                    or (existing.generation == intent.generation
                        and existing.profile_sequence > intent.profile_sequence)):
                return {"applied": False, "reason": "adaptive-coordinator-stale"}
        provider = getattr(self, "_h264_policy_provider", None)
        current = provider.current() if provider is not None else None
        if current is None or current.policy is None or current.intent is None:
            return {"applied": False, "reason": "no-current-policy"}
        previous = current.intent
        if any(getattr(intent, field, None) != getattr(previous, field) for field in
               ("connection_attempt_id", "generation", "path", "width", "height", "profile_sequence")):
            return {"applied": False, "reason": "adaptive-scope-change"}
        decision = select_measured_media_policy(
            current.policy, intent, getattr(self, "_adaptive_local_qualification", None),
            context=getattr(self, "_adaptive_qualification_context", None))
        if not decision.changed:
            return {"applied": False, "reason": decision.reason}
        if (not self._authority_matches(authority)
                or getattr(self, "_media_apply_coordinator", None) is not coordinator
                or coordinator._attempt_id != intent.connection_attempt_id):
            return {"applied": False, "reason": "adaptive-authority-mismatch"}
        # Reuse existing generation/coalescing admission and codec-open observer.
        # This method has no inbound handler and no automatic retry loop.
        result = self._apply_encoder_bitrate_kbps(
            decision.policy.target_bitrate_bps // 1000, policy=decision.policy)
        return dict(result, reason=decision.reason)

    def _apply_encoder_bitrate_kbps(self, bitrate_kbps, policy=None):
        """Return an honest bitrate-application result for the current encoder."""
        try:
            bitrate_bps = max(250_000, min(int(bitrate_kbps) * 1000, 8_000_000))
        except (TypeError, ValueError):
            return {
                "requested": 0,
                "clamped": 0,
                "effective": 0,
                "applied": False,
                "applyMode": "invalid",
                "reopenRequired": False,
            }
        sender = getattr(self, "video_sender", None)
        encoder = self._video_encoder()
        if encoder is None:
            return {
                "requested": bitrate_bps,
                "clamped": bitrate_bps,
                "effective": 0,
                "applied": False,
                "applyMode": "no-encoder",
                "reopenRequired": False,
            }

        apply_identity = None
        coordinator = getattr(self, "_media_apply_coordinator", None)
        if policy is not None:
            if coordinator is None:
                coordinator = self._media_apply_coordinator = MediaApplyCoordinator()
            attempt_id = str(getattr(policy, "connection_attempt_id", "") or "")
            if attempt_id:
                if coordinator._attempt_id != attempt_id:
                    coordinator.bind_attempt(attempt_id)
                apply_identity = MediaApplyIdentity(
                    attempt_id=attempt_id,
                    generation=int(getattr(policy, "generation", 0) or 0),
                    profile_sequence=int(getattr(self, "_media_profile_sequence", 0) or 0),
                    fingerprint=policy.fingerprint(),
                )
                decision = coordinator.admit(apply_identity)
                self._media_apply_last_decision = decision
                if decision.decision == "reject":
                    logger.warning(
                        "WRD_MEDIA_APPLY decision=reject reason=%s source=media-profile attempt=%s generation=%s fingerprint=%s",
                        decision.reason, attempt_id, apply_identity.generation, apply_identity.fingerprint,
                    )
                    return {
                        "requested": bitrate_bps,
                        "clamped": int(policy.target_bitrate_bps),
                        "effective": int(getattr(getattr(encoder, "codec", None), "bit_rate", 0) or 0),
                        "applied": False,
                        "applyMode": "stale",
                        "reopenRequired": False,
                    }
                if decision.decision == "no-op":
                    result = {
                        "requested": bitrate_bps,
                        "clamped": int(policy.target_bitrate_bps),
                        "effective": int(getattr(getattr(encoder, "codec", None), "bit_rate", 0) or 0),
                        "applied": False,
                        "applyMode": "no-op",
                        "reopenRequired": False,
                    }
                    logger.info(
                        "WRD_MEDIA_APPLY decision=no-op reason=%s source=media-profile attempt=%s generation=%s fingerprint=%s",
                        decision.reason, attempt_id, apply_identity.generation, apply_identity.fingerprint,
                    )
                    return result

        if policy is not None and sender is not None:
            # Lazy creation/rebuild uses the policy owned by this sender.
            sender._wrd_h264_policy = policy
            self._frame_trace_context = self._frame_trace_context_for_policy(policy)
            sender._wrd_frame_trace_context = self._frame_trace_context
            if getattr(self, "screen_track", None) is not None:
                self.screen_track._frame_trace_context = self._frame_trace_context
            if hasattr(encoder, "_frame_trace_context"):
                encoder._frame_trace_context = self._frame_trace_context
            stage = getattr(encoder, "stage_policy_update", None)
            staged = bool(callable(stage) and stage(policy))
            observer = getattr(encoder, "set_media_apply_observer", None)
            if apply_identity is not None:
                if staged or getattr(encoder, "codec", None) is None:
                    # A queued policy is applied by the next real codec open;
                    # this also covers an initial policy whose encoder has not
                    # produced its first frame yet.
                    if callable(observer):
                        observer(self._on_media_policy_applied, apply_identity)
                else:
                    # The encoder already owns this exact policy and codec, so
                    # the request is demonstrably applied even though no
                    # reopen was needed.
                    self._on_media_policy_applied(apply_identity, encoder)
            if staged:
                # A staged policy owns both its bitrate bounds and the safe
                # next-frame codec reopen. Calling set_target_bitrate first
                # would clamp against the old (for example 720p) policy and
                # leave observability reporting that stale target.
                return {
                    "requested": bitrate_bps,
                    "clamped": int(policy.target_bitrate_bps),
                    "effective": int(getattr(getattr(encoder, "codec", None), "bit_rate", 0) or 0),
                    "applied": False,
                    "applyMode": "policy-staged",
                    "reopenRequired": getattr(encoder, "codec", None) is not None,
                }
        try:
            note_source = getattr(encoder, "note_bitrate_request", None)
            if callable(note_source):
                note_source("media-profile")
            setter = getattr(encoder, "set_target_bitrate", None)
            if callable(setter):
                result = setter(bitrate_bps)
                stage = getattr(encoder, "stage_policy_update", None)
                if policy is not None and callable(stage):
                    stage(policy)
                return result
        except Exception as exc:
            logger.debug("encoder bitrate hot-update failed: %s", type(exc).__name__)
        return {
            "requested": bitrate_bps,
            "clamped": bitrate_bps,
            "effective": int(getattr(getattr(encoder, "codec", None), "bit_rate", 0) or 0),
            "applied": False,
            "applyMode": "reopen-required",
            "reopenRequired": True,
        }

    def _validate_media_activity_request(self, data):
        """Pure validation for Signal-forwarded media-activity-change (no side effects)."""
        if not isinstance(data, dict):
            return False, "invalid-envelope", None
        if data.get("schemaVersion") != 1:
            return False, "invalid-schema", None
        state = data.get("state")
        if state not in ("active", "suspended"):
            return False, "invalid-state", None
        generation = data.get("generation")
        if not valid_relay_integer(generation, 1):
            return False, "invalid-generation", None
        attempt_id = data.get("connectionAttemptId")
        if not valid_relay_nonce(attempt_id, 128):
            return False, "invalid-attempt", None
        viewer_id = data.get("viewerId")
        if not isinstance(viewer_id, str) or not viewer_id:
            return False, "invalid-viewer", None
        lease_id = data.get("leaseId")
        lease_epoch = data.get("leaseEpoch")
        if not isinstance(lease_id, str) or len(lease_id) < 16:
            return False, "invalid-lease", None
        if not valid_relay_integer(lease_epoch, 1):
            return False, "invalid-lease", None

        binding = getattr(self, "_active_input_binding", None)
        if not isinstance(binding, dict):
            return False, "no-active-binding", None
        if binding.get("viewerId") != viewer_id:
            return False, "viewer-mismatch", None
        if binding.get("leaseId") != lease_id or binding.get("leaseEpoch") != lease_epoch:
            return False, "stale-lease", None
        # Media activity must match the current offer binding attempt. Prior media
        # progress from a different attempt is irrelevant and must not block the
        # new attempt (generation may restart from a small value).
        bound_attempt = binding.get("connectionAttemptId")
        if isinstance(bound_attempt, str) and bound_attempt and bound_attempt != attempt_id:
            return False, "wrong-attempt", None

        current = getattr(self, "_media_activity_binding", None)
        if (
            isinstance(current, dict)
            and current.get("connectionAttemptId") == attempt_id
            and isinstance(current.get("generation"), int)
            and generation <= current["generation"]
        ):
            return False, "stale-generation", None

        return True, None, {
            "schemaVersion": 1,
            "state": state,
            "generation": generation,
            "connectionAttemptId": attempt_id,
            "viewerId": viewer_id,
            "leaseEpoch": lease_epoch,
            "reasons": data.get("reasons") if isinstance(data.get("reasons"), list) else [],
        }

    def _retained_media_attempt_sequence(self, attempt_id):
        for owner in (getattr(self, "_active_input_binding", None),
                      getattr(self, "_media_activity_binding", None)):
            if not isinstance(owner, dict) or owner.get("connectionAttemptId") != attempt_id:
                continue
            sequence = owner.get("connectionAttemptSequence")
            if type(sequence) is int and sequence >= 1:
                return {"connectionAttemptSequence": sequence}
        return {}

    async def on_media_activity_change(self, data):
        """Apply lease-bound media suspend/resume demand from the active controller."""
        lock = getattr(self, "_media_activity_lock", None)
        if lock is None:
            lock = self._media_activity_lock = asyncio.Lock()
        async with lock:
            ok, reason, normalized = self._validate_media_activity_request(data)
            if not ok:
                await self._emit_media_activity_ack(
                    viewer_id=data.get("viewerId") if isinstance(data, dict) else None,
                    state=data.get("state") if isinstance(data, dict) else "suspended",
                    generation=data.get("generation") if isinstance(data, dict) else None,
                    connection_attempt_id=data.get("connectionAttemptId") if isinstance(data, dict) else None,
                    applied=False,
                    reject_reason=reason,
                )
                return

            authority = self._capture_authority()
            applied = False
            keyframe_requested = False
            screen_track = getattr(self, "screen_track", None)
            capture_seq = int(getattr(screen_track, "_capture_seq", 0) or 0)
            step_ok = {
                "input": True,
                "sender": True,
                "capture": True,
                "relay": True,
            }
            network_mode = None
            try:
                binding = getattr(self, "_active_input_binding", None)
                if isinstance(binding, dict):
                    network_mode = binding.get("networkMode")
            except Exception:
                network_mode = None
            tunnel_mode = network_mode == "tunnel" or (
                getattr(self, "relay_streamer", None) is not None
                and getattr(self, "pc", None) is None
                and getattr(self, "video_sender", None) is None
            )
            try:
                if normalized["state"] == "suspended":
                    # 1) freeze desktop input for this attempt
                    try:
                        if getattr(self, "input_handler", None) is not None:
                            self.input_handler.release_all_mouse_buttons(reason="media-suspended")
                            if hasattr(self.input_handler, "release_all_keys"):
                                self.input_handler.release_all_keys(reason="media-suspended")
                    except Exception as exc:
                        step_ok["input"] = False
                        logger.warning("media suspend input freeze failed: %s", type(exc).__name__)
                    # 2) suspend every live video sender on the current PC
                    sender_adapter = getattr(self, "media_sender", None)
                    if sender_adapter is None:
                        sender_adapter = AiortcMediaSender(getattr(self, "video_sender", None))
                    primary_suspend = sender_adapter.suspend()
                    self.media_sender = sender_adapter
                    sender_needed = (
                        getattr(self, "video_sender", None) is not None
                        or getattr(self, "pc", None) is not None
                    )
                    if sender_needed and primary_suspend is False and getattr(self, "video_sender", None) is not None:
                        step_ok["sender"] = False
                    pc = getattr(self, "pc", None)
                    if pc is not None and hasattr(pc, "getSenders"):
                        try:
                            for sender in list(pc.getSenders() or []):
                                track = getattr(sender, "track", None)
                                if track is None and sender is getattr(self, "video_sender", None):
                                    if AiortcMediaSender(sender).suspend() is False:
                                        step_ok["sender"] = False
                                    continue
                                kind = getattr(track, "kind", None) if track is not None else None
                                if kind == "video" or sender is getattr(self, "video_sender", None) or track is screen_track:
                                    if AiortcMediaSender(sender).suspend() is False:
                                        step_ok["sender"] = False
                        except Exception as exc:
                            step_ok["sender"] = False
                            logger.warning("media suspend getSenders failed: %s", type(exc).__name__)
                    # 3) suspend capture and clear buffers (before any further recv work)
                    if screen_track is not None and hasattr(screen_track, "set_suspended"):
                        try:
                            capture_seq = screen_track.set_suspended(True)
                        except Exception as exc:
                            step_ok["capture"] = False
                            logger.warning("media suspend capture failed: %s", type(exc).__name__)
                    # 4) suspend tunnel production without tearing down control/terminal.
                    relay = getattr(self, "relay_streamer", None)
                    if relay is not None and hasattr(relay, "set_suspended"):
                        try:
                            relay.set_suspended(True)
                        except Exception as exc:
                            step_ok["relay"] = False
                            logger.warning("media suspend relay failed: %s", type(exc).__name__)
                    elif relay is not None and getattr(relay, "enabled", False):
                        try:
                            await relay.stop()
                            if not self._authority_matches(authority):
                                return
                        except Exception as exc:
                            if not self._authority_matches(authority):
                                return
                            step_ok["relay"] = False
                            logger.warning("media suspend relay stop failed: %s", type(exc).__name__)
                    applied = all(step_ok.values())
                    # Fail-closed: always land in suspended even when one step fails.
                    self._media_activity_suspended = True
                    try:
                        if screen_track is not None and hasattr(screen_track, "set_suspended"):
                            screen_track.set_suspended(True)
                    except Exception:
                        pass
                    try:
                        if getattr(self, "media_sender", None) is not None:
                            self.media_sender.suspend()
                    except Exception:
                        pass
                    emit_host_event(
                        logger,
                        event="host_media_suspended" if applied else "host_media_suspend_failed",
                        message="Host media suspended" if applied else "Host media suspend failed closed",
                        meta={
                            "generation": normalized["generation"],
                            "connectionAttemptId": normalized["connectionAttemptId"],
                            "captureSeq": capture_seq,
                            "senderEnabled": False,
                            "keyframeRequested": False,
                            "steps": step_ok,
                            "reasons": list(normalized.get("reasons") or [])[:8],
                        },
                    )
                else:
                    # Resume: capture ready, then sender/keyframe, then tunnel.
                    capture_failed_reason = None
                    relay = getattr(self, "relay_streamer", None)
                    pc = getattr(self, "pc", None)
                    pc_state = None
                    try:
                        pc_state = getattr(pc, "connectionState", None) or getattr(pc, "iceConnectionState", None)
                    except Exception:
                        pc_state = None
                    # Tunnel has no PC by design. WebRTC resume on a missing/dead PC
                    # must not wait 2s for capture or report success on a dead sender.
                    if not tunnel_mode and (pc is None or pc_state in {"closed", "failed"}):
                        step_ok["sender"] = False
                        capture_failed_reason = "closed"
                    elif screen_track is not None and hasattr(screen_track, "set_suspended"):
                        try:
                            baseline = screen_track.set_suspended(False)
                            if hasattr(screen_track, "wait_for_fresh_capture"):
                                fresh = await asyncio.to_thread(
                                    screen_track.wait_for_fresh_capture,
                                    baseline,
                                    2.0,  # relay paths need more warmup time under CPU load
                                )
                                if not self._authority_matches(authority):
                                    return
                                if fresh is not True:
                                    step_ok["capture"] = False
                                    capture_failed_reason = "fresh-capture-timeout"
                            capture_seq = int(getattr(screen_track, "_capture_seq", 0) or 0)
                        except Exception as exc:
                            if not self._authority_matches(authority):
                                return
                            step_ok["capture"] = False
                            capture_failed_reason = "fresh-capture-timeout"
                            logger.warning("media resume capture failed: %s", type(exc).__name__)
                    keyframe_requested = False
                    if step_ok["capture"] and capture_failed_reason != "closed":
                        sender_adapter = getattr(self, "media_sender", None)
                        if sender_adapter is None:
                            sender_adapter = AiortcMediaSender(getattr(self, "video_sender", None))
                        resume_result = sender_adapter.resume(screen_track)
                        self.media_sender = sender_adapter
                        keyframe_requested = bool(resume_result.get("keyframeRequested"))
                        sender_present = getattr(self, "video_sender", None) is not None or getattr(sender_adapter, "_sender", None) is not None
                        if sender_present and not bool(resume_result.get("ok")):
                            step_ok["sender"] = False
                        elif not sender_present and not tunnel_mode and screen_track is not None:
                            # WebRTC path expected a sender when capture track is live.
                            step_ok["sender"] = False
                        if relay is not None and hasattr(relay, "set_suspended"):
                            try:
                                relay.set_suspended(False)
                            except Exception as exc:
                                step_ok["relay"] = False
                                logger.warning("media resume relay failed: %s", type(exc).__name__)
                        if tunnel_mode and relay is None and not sender_present and screen_track is None:
                            step_ok["relay"] = False
                    applied = all(step_ok.values())
                    if not applied:
                        # Fail closed: re-suspend and never partially restore input/media.
                        self._media_activity_suspended = True
                        try:
                            if screen_track is not None and hasattr(screen_track, "set_suspended"):
                                screen_track.set_suspended(True)
                        except Exception:
                            pass
                        try:
                            if getattr(self, "media_sender", None) is not None:
                                self.media_sender.suspend()
                        except Exception:
                            pass
                        try:
                            if relay is not None and hasattr(relay, "set_suspended"):
                                relay.set_suspended(True)
                        except Exception:
                            pass
                    else:
                        self._media_activity_suspended = False
                    emit_host_event(
                        logger,
                        event="host_media_resumed" if applied else "host_media_resume_failed",
                        message="Host media resumed" if applied else "Host media resume failed closed",
                        meta={
                            "generation": normalized["generation"],
                            "connectionAttemptId": normalized["connectionAttemptId"],
                            "captureSeq": capture_seq,
                            "senderEnabled": applied,
                            "keyframeRequested": keyframe_requested if applied else False,
                            "steps": step_ok,
                            "reason": None if applied else (capture_failed_reason or "execution-failed"),
                        },
                    )
            except Exception as exc:
                if not self._authority_matches(authority):
                    return
                logger.error("media activity apply failed: %s", type(exc).__name__)
                applied = False
                # Stay safe/suspended on failure.
                self._media_activity_suspended = True
                try:
                    screen_track = getattr(self, "screen_track", None)
                    if screen_track is not None and hasattr(screen_track, "set_suspended"):
                        screen_track.set_suspended(True)
                except Exception:
                    pass
                try:
                    if getattr(self, "media_sender", None) is not None:
                        self.media_sender.suspend()
                except Exception:
                    pass

            if not self._authority_matches(authority):
                return
            if applied:
                # This binding is applied progress, not request history. Preserve
                # the previous generation so a transient failure can replay once.
                self._media_activity_binding = {
                    **self._retained_media_attempt_sequence(normalized["connectionAttemptId"]),
                    "viewerId": normalized["viewerId"],
                    "connectionAttemptId": normalized["connectionAttemptId"],
                    "generation": normalized["generation"],
                    "state": "suspended" if self._media_activity_suspended else normalized["state"],
                }
            reject_reason = None
            if not applied:
                reject_reason = locals().get("capture_failed_reason") or "execution-failed"
            await self._emit_media_activity_ack(
                viewer_id=normalized["viewerId"],
                state="suspended" if self._media_activity_suspended else normalized["state"],
                generation=normalized["generation"],
                connection_attempt_id=normalized["connectionAttemptId"],
                applied=applied,
                keyframe_requested=keyframe_requested if applied else False,
                reject_reason=reject_reason,
            )

    async def _emit_media_activity_ack(
        self,
        viewer_id,
        state,
        generation,
        connection_attempt_id,
        applied,
        reject_reason=None,
        keyframe_requested=False,
    ):
        sio = getattr(self, "sio", None)
        if sio is None:
            return
        payload = {
            "schemaVersion": 1,
            "state": "active" if state == "active" else "suspended",
            "generation": generation if isinstance(generation, int) else None,
            "connectionAttemptId": connection_attempt_id if isinstance(connection_attempt_id, str) else None,
            "applied": bool(applied),
            "keyframeRequested": bool(keyframe_requested),
            "viewerId": viewer_id if isinstance(viewer_id, str) else None,
        }
        if reject_reason:
            payload["reason"] = str(reject_reason)[:64]
        # Never echo leaseId.
        await sio.emit("media-activity-ack", payload)

    async def _emit_relay_stream_control_ack(
        self,
        *,
        viewer_id,
        state,
        generation,
        connection_attempt_id,
        applied,
        reject_reason=None,
        start_request_id=None,
        relay_scope=None,
    ):
        sio = getattr(self, "sio", None)
        if sio is None:
            return
        payload = {
            "schemaVersion": 1,
            "state": "active" if state == "active" else "suspended",
            "generation": generation if isinstance(generation, int) else None,
            "connectionAttemptId": connection_attempt_id if isinstance(connection_attempt_id, str) else None,
            "applied": bool(applied),
            "viewerId": viewer_id if isinstance(viewer_id, str) else None,
        }
        if valid_relay_scope(relay_scope):
            payload.update(relayFrameSchemaVersion=1, relayScope=dict(relay_scope))
        if start_request_id is not None:
            payload.update(relayControlKind='start', relayStartRequestId=start_request_id)
        if reject_reason:
            payload["reason"] = str(reject_reason)[:64]
        await sio.emit("relay-stream-control-ack", payload)

    def _is_tunnel_media_control(self, data):
        if not isinstance(data, dict):
            return False
        if data.get("mediaControlSchemaVersion") == 1:
            return True
        return (
            data.get("schemaVersion") == 2
            and data.get("state") in ("active", "suspended")
            and isinstance(data.get("generation"), int)
            and isinstance(data.get("connectionAttemptId"), str)
        )

    async def _apply_tunnel_media_control(self, data):
        """Suspend/resume tunnel producer for the current attempt without rebuilding PC."""
        viewer_id = data.get("viewerId")
        state = data.get("state")
        if state not in ("active", "suspended"):
            state = "active" if data.get("enabled") else "suspended"
        generation = data.get("generation")
        attempt_id = data.get("connectionAttemptId")
        lease_id = data.get("leaseId")
        lease_epoch = data.get("leaseEpoch")

        ok, reason, _normalized = self._validate_media_activity_request({
            "schemaVersion": 1,
            "state": state,
            "generation": generation,
            "connectionAttemptId": attempt_id,
            "viewerId": viewer_id,
            "leaseId": lease_id,
            "leaseEpoch": lease_epoch,
            "reasons": data.get("reasons") if isinstance(data.get("reasons"), list) else [],
        })
        if not ok:
            await self._emit_relay_stream_control_ack(
                viewer_id=viewer_id,
                state=state,
                generation=generation,
                connection_attempt_id=attempt_id,
                applied=False,
                reject_reason=reason,
            )
            return

        authority = self._capture_authority()
        relay = None
        def owns_relay():
            return self._authority_matches(authority) and self.relay_streamer is relay

        media_scope = {'connectionAttemptId': attempt_id, 'mediaGeneration': generation,
                       'leaseEpoch': lease_epoch}
        applied = False
        try:
            if not self.relay_streamer:
                self.relay_streamer = TunnelRelayStreamer(self.sio)
            relay = self.relay_streamer
            if state == "suspended":
                # Freeze input + stop new capture/JPEG/relay without tearing Socket lifecycle.
                try:
                    if getattr(self, "input_handler", None) is not None:
                        self.input_handler.release_all_mouse_buttons(reason="media-suspended")
                        if hasattr(self.input_handler, "release_all_keys"):
                            self.input_handler.release_all_keys(reason="media-suspended")
                except Exception as exc:
                    logger.warning("tunnel suspend input freeze failed: %s", type(exc).__name__)
                    raise
                if hasattr(relay, "set_suspended"):
                    relay.set_suspended(True)
                else:
                    await relay.stop()
                    if not owns_relay():
                        return
                self._media_activity_suspended = True
                applied = True
            else:
                # Resume producer for current generation; Viewer still waits for fresh frame.
                if getattr(relay, "viewer_id", None) != viewer_id or not getattr(relay, "enabled", True):
                    started = await relay.start(
                        viewer_id,
                        width=data.get("width", 960),
                        height=data.get("height", 540),
                        fps=data.get("fps", 8),
                        authority_is_current=owns_relay,
                        media_scope=media_scope,
                    )
                    if not owns_relay():
                        return
                    if started is False:
                        raise RuntimeError("relay-start-superseded")
                if hasattr(relay, "set_suspended"):
                    relay.set_suspended(False)
                self._media_activity_suspended = False
                applied = True

            if hasattr(relay, 'bind_media_scope'):
                relay.bind_media_scope(media_scope)
                relay._authority_is_current = owns_relay
            self._media_activity_binding = {
                **self._retained_media_attempt_sequence(attempt_id),
                "viewerId": viewer_id,
                "connectionAttemptId": attempt_id,
                "generation": generation,
                "state": state,
            }
        except Exception as exc:
            if not owns_relay():
                return
            logger.warning("tunnel media control apply failed: %s", type(exc).__name__)
            applied = False
            try:
                if hasattr(relay, "set_suspended"):
                    relay.set_suspended(True)
            except Exception:
                pass
            self._media_activity_suspended = True
            state = "suspended"

        if not owns_relay():
            return
        await self._emit_relay_stream_control_ack(
            viewer_id=viewer_id,
            state=state if applied else "suspended",
            generation=generation,
            connection_attempt_id=attempt_id,
            applied=applied,
            relay_scope=getattr(relay, 'relay_scope', None) if applied else None,
            reject_reason=None if applied else "execution-failed",
        )

    async def on_relay_stream_control(self, data):
        """Start/stop Socket.IO tunnel video relay for networks where WebRTC ICE fails."""
        authority = self._capture_authority()
        try:
            if self._is_tunnel_media_control(data):
                lock = getattr(self, "_media_activity_lock", None)
                if lock is None:
                    lock = self._media_activity_lock = asyncio.Lock()
                async with lock:
                    if not self._authority_matches(authority):
                        return
                    await self._apply_tunnel_media_control(data)
                return
            if 'relayFrameSchemaVersion' in data and data.get('enabled'):
                lock = getattr(self, '_media_activity_lock', None)
                if lock is None:
                    lock = self._media_activity_lock = asyncio.Lock()
                async with lock:
                    if not self._authority_matches(authority):
                        return
                    await self._start_scoped_relay(data, authority)
                return
            enabled = bool(data.get("enabled"))
            viewer_id = data.get("viewerId")
            if not self.relay_streamer:
                self.relay_streamer = TunnelRelayStreamer(self.sio)
            relay = self.relay_streamer
            if enabled and viewer_id:
                # Attempt authority is established only by offer or
                # connection-attempt-bind. Do not invent it from relay start.
                await relay.start(
                    viewer_id,
                    width=data.get("width", 960),
                    height=data.get("height", 540),
                    fps=data.get("fps", 8),
                    authority_is_current=lambda: self._authority_matches(authority) and self.relay_streamer is relay,
                )
                if not self._authority_matches(authority) or self.relay_streamer is not relay:
                    return
            else:
                active_viewer_id = getattr(self.relay_streamer, "viewer_id", None)
                if viewer_id and active_viewer_id and viewer_id != active_viewer_id:
                    logger.info(
                        "Ignoring stale tunnel relay stop viewer=%s active=%s",
                        viewer_id,
                        active_viewer_id,
                    )
                    return
                await relay.stop()
                if not self._authority_matches(authority) or self.relay_streamer is not relay:
                    return
                logger.info("Tunnel relay stream stopped viewer=%s", viewer_id)
        except Exception as e:
            logger.error(f"Error handling relay stream control: {e}")

    async def _start_scoped_relay(self, data, authority):
        """Ordinary generation-zero start uses existing bound authority, not media applyAck."""
        binding = getattr(self, '_active_input_binding', None) or {}
        media = getattr(self, '_media_activity_binding', None) or {}
        request_id = data.get('relayStartRequestId')
        attempt = data.get('connectionAttemptId')
        generation = data.get('relayMediaGeneration')
        valid = (type(data.get('schemaVersion')) is int and data['schemaVersion'] == 2
                 and type(data.get('relayFrameSchemaVersion')) is int and data['relayFrameSchemaVersion'] == 1
                 and valid_relay_nonce(request_id, 64) and valid_relay_nonce(attempt, 128)
                 and valid_relay_integer(generation) and valid_relay_integer(data.get('leaseEpoch'), 1)
                 and binding.get('viewerId') == data.get('viewerId')
                 and binding.get('leaseId') == data.get('leaseId') and bool(binding.get('leaseId'))
                 and binding.get('leaseEpoch') == data.get('leaseEpoch')
                 and binding.get('connectionAttemptId') == attempt
                 and media.get('viewerId') == binding.get('viewerId')
                 and media.get('connectionAttemptId') == attempt
                 and media.get('generation') == generation and media.get('state') == 'active'
                 and not getattr(self, '_media_activity_suspended', False))
        if not valid:
            await self._emit_relay_stream_control_ack(
                viewer_id=data.get('viewerId'), state='active', generation=generation,
                connection_attempt_id=attempt, applied=False, start_request_id=request_id,
                reject_reason='invalid-relay-start')
            return
        if not self.relay_streamer:
            self.relay_streamer = TunnelRelayStreamer(self.sio)
        relay = self.relay_streamer
        self._relay_start_request = request = object()
        def owns_relay():
            return (self._authority_matches(authority) and self.relay_streamer is relay
                    and self._relay_start_request is request
                    and self._media_activity_binding is media)
        started = await relay.start(
            binding['viewerId'], width=data.get('width', 960), height=data.get('height', 540),
            fps=data.get('fps', 8), authority_is_current=owns_relay,
            media_scope={'connectionAttemptId': binding['connectionAttemptId'],
                         'mediaGeneration': media['generation'], 'leaseEpoch': binding['leaseEpoch']})
        if not owns_relay():
            return
        await self._emit_relay_stream_control_ack(
            viewer_id=binding['viewerId'], state='active', generation=media['generation'],
            connection_attempt_id=binding['connectionAttemptId'], applied=started is not False,
            start_request_id=request_id, relay_scope=relay.relay_scope if started is not False else None,
            reject_reason='relay-start-failed' if started is False else None)

    async def on_connection_attempt_bind(self, data):
        """Adopt Signal's authoritative viewer/attempt bind for tunnel (no SDP offer)."""
        if not isinstance(data, dict):
            return
        binding = getattr(self, "_active_input_binding", None)
        attempt_id = data.get("connectionAttemptId")
        viewer_id = data.get("viewerId")
        if not isinstance(binding, dict) or not isinstance(attempt_id, str) or not attempt_id:
            return
        if not isinstance(viewer_id, str) or not viewer_id:
            return
        # Signal is the authority for active controller + attempt; Host only accepts
        # binds that match the currently granted viewer lease identity.
        if binding.get("viewerId") != viewer_id:
            return
        lease_id = data.get("leaseId")
        lease_epoch = data.get("leaseEpoch")
        if isinstance(lease_id, str) and lease_id and binding.get("leaseId") not in (None, lease_id):
            return
        if isinstance(lease_epoch, int) and lease_epoch >= 1 and binding.get("leaseEpoch") not in (None, lease_epoch):
            return
        sequence = data.get("connectionAttemptSequence")
        prior_sequence = binding.get("connectionAttemptSequence")
        if isinstance(sequence, int) and sequence >= 1:
            if isinstance(prior_sequence, int) and sequence < prior_sequence:
                return
            if (
                isinstance(prior_sequence, int)
                and sequence == prior_sequence
                and binding.get("connectionAttemptId") not in (None, attempt_id)
            ):
                return
        if binding.get("connectionAttemptId") == attempt_id and binding.get("connectionAttemptSequence") == sequence:
            return
        self._advance_authority()
        # Any capture already warming for the old attempt loses permission.
        track = getattr(self, "screen_track", None)
        if track is not None and hasattr(track, "set_suspended"):
            track.set_suspended(True)
        sender = getattr(self, "media_sender", None)
        if sender is not None:
            sender.suspend()
        relay = getattr(self, "relay_streamer", None)
        if relay is not None and hasattr(relay, "set_suspended"):
            relay.set_suspended(True)
        # This new attempt starts with active demand (generation 0). Freezing
        # the previous attempt's resources is not a request to pause the new
        # offer: a fresh visible Viewer has no resume intent to replay. Keep
        # those old resources frozen; the new offer installs its own media.
        # An explicit pause for this attempt can still set this flag before SDP
        # completes, and an idempotent bind above will preserve that pause.
        self._media_activity_suspended = False
        if isinstance(sequence, int) and sequence >= 1:
            binding["connectionAttemptSequence"] = sequence
        binding["connectionAttemptId"] = attempt_id
        coordinator = getattr(self, "_media_apply_coordinator", None)
        if coordinator is None:
            coordinator = self._media_apply_coordinator = MediaApplyCoordinator()
        if coordinator._attempt_id != attempt_id:
            coordinator.bind_attempt(attempt_id)
        self._media_profile_sequence = 0
        # Tunnel path has no offer networkMode; keep explicit tunnel when bound this way.
        if data.get("networkMode") in ("tunnel", "stun", "relay", "auto"):
            binding["networkMode"] = data.get("networkMode")
        elif not binding.get("networkMode"):
            binding["networkMode"] = "tunnel"
        self._media_activity_binding = {
            "viewerId": viewer_id,
            "connectionAttemptId": attempt_id,
            "generation": 0,
            "state": "active",
        }
        if isinstance(sequence, int) and sequence >= 1:
            self._media_activity_binding["connectionAttemptSequence"] = sequence

        queue = getattr(self, '_input_admission', None)
        if queue is not None and not queue.snapshot()['pendingCount'] and not queue.unordered_snapshot()['pendingCount']:
            queue.resume()

    async def on_relay_frame_ack(self, data):
        try:
            relay = self.relay_streamer
            if not relay or data.get('viewerId') != relay.viewer_id:
                return
            if relay.relay_scope is not None:
                binding = getattr(self, '_active_input_binding', None) or {}
                media = getattr(self, '_media_activity_binding', None) or {}
                if (data.get('schemaVersion') != 2
                    or binding.get('viewerId') != relay.viewer_id
                    or data.get('leaseId') != binding.get('leaseId')
                    or type(data.get('leaseEpoch')) is not int
                    or data.get('leaseEpoch') != binding.get('leaseEpoch')
                    or binding.get('connectionAttemptId') != relay.relay_scope['connectionAttemptId']
                    or media.get('generation') != relay.relay_scope['mediaGeneration']
                    or media.get('state') != 'active' or relay.suspended
                    or (relay._authority_is_current and not relay._authority_is_current())):
                    return
            relay.ack(data.get('frameId'), relay_scope=data.get('relayScope'),
                      relay_frame_schema_version=data.get('relayFrameSchemaVersion'))
        except Exception as e:
            logger.debug(f"Error handling relay frame ack: {e}")

    async def on_viewer_status(self, data):
        """Update local floating overlay with viewer count and visitors."""
        try:
            logger.info(f"Viewer status: {data.get('onlineCount', 0)} online")
            if data.get("onlineCount", 0) == 0:
                connection = getattr(self, "_signal_generation", 0)
                authority = self._capture_authority()
                operation = getattr(self, "_control_operation", None)
                lock = getattr(self, "_control_transition_lock", None)
                if lock is None:
                    lock = self._control_transition_lock = asyncio.Lock()
                async with lock:
                    if (connection != getattr(self, "_signal_generation", 0)
                            or not self._authority_matches(authority)):
                        return
                    # A trusted reset may already own detached resources. Only
                    # its same-scope, completed barrier proves this status redundant.
                    reset_completed = (
                        type(operation) is tuple and len(operation) == 3
                        and type(operation[0]) is int and operation[0] > 0
                        and operation[1:] == ("reset", "pending")
                        and getattr(self, "_control_operation", None)
                            == (operation[0], "reset", "applied")
                        and getattr(self, "_active_input_binding", None) is None
                        and getattr(self, "current_viewer_id", None) is None
                        and all(getattr(self, name, None) is None for name in (
                            "relay_streamer", "pc", "screen_track", "video_sender",
                            "_input_datachannel", "_input_move_datachannel",
                            "media_sender", "capture_adapter"))
                    )
                    if not reset_completed:
                        relay = getattr(self, "relay_streamer", None)
                        if relay:
                            await relay.stop()
                        if (connection != getattr(self, "_signal_generation", 0)
                                or not self._authority_matches(authority)):
                            return
                        await self._close_peer_connection(
                            reason="viewer-disconnected",
                            reset_offer_state=True,
                        )
            self.overlay.send({
                "type": "viewer-status",
                "onlineCount": data.get("onlineCount", 0),
                "viewers": data.get("viewers", [])
            })
        except Exception as e:
            logger.error(f"Error handling viewer status: {e}")

    async def on_host_status(self, data):
        logger.info(f"Host status: {data}")

    def _log_video_codecs(self, label, sdp):
        """Log the negotiated video codec order without dumping full SDP."""
        try:
            video_payloads = []
            payload_names = {}
            fmtp = {}
            in_video = False
            for line in sdp.splitlines():
                if line.startswith("m="):
                    in_video = line.startswith("m=video")
                    if in_video:
                        parts = line.split()
                        video_payloads = parts[3:]
                    continue
                if not in_video:
                    continue
                if line.startswith("a=rtpmap:"):
                    payload, name = line[9:].split(" ", 1)
                    payload_names[payload] = name
                elif line.startswith("a=fmtp:"):
                    payload, params = line[7:].split(" ", 1)
                    fmtp[payload] = params

            ordered = []
            for payload in video_payloads:
                name = payload_names.get(payload, f"pt/{payload}")
                params = fmtp.get(payload)
                if params:
                    ordered.append(f"{payload}:{name} [{params}]")
                else:
                    ordered.append(f"{payload}:{name}")
            logger.info("SDP_%s video_codecs=%s", label, " | ".join(ordered[:12]) or "none")
            self._log_ice_candidate_summary(label, sdp)
        except Exception as e:
            logger.warning(f"Failed to parse {label} video codecs: {e}")

    def _log_ice_candidate_summary(self, label, sdp):
        """Log SDP ICE candidate types without dumping full private SDP."""
        try:
            summary = {}
            for line in sdp.splitlines():
                if not line.startswith("a=candidate:"):
                    continue
                parts = line[12:].split()
                if len(parts) < 8:
                    continue
                protocol = parts[2].lower()
                ip = parts[4]
                port = parts[5]
                cand_type = parts[7]
                summary[cand_type] = summary.get(cand_type, 0) + 1
                logger.info(
                    "SDP_%s ice_candidate type=%s protocol=%s endpoint=%s:%s",
                    label,
                    cand_type,
                    protocol,
                    ip,
                    port,
                )
            if not summary:
                logger.info("SDP_%s ice_candidates=none", label)
            else:
                logger.info("SDP_%s ice_candidate_summary=%s", label, summary)
                logger.info("WRD_CANDIDATE_SUMMARY side=%s summary=%s", label, summary)
        except Exception as e:
            logger.warning(f"Failed to parse {label} ICE candidates: {e}")

    def _prefer_h264_transceivers(self, pc=None):
        """Prefer H.264 for lower latency and better browser decoder support."""
        try:
            from aiortc import RTCRtpSender

            video_codecs = list(RTCRtpSender.getCapabilities("video").codecs)
            h264_codecs = [codec for codec in video_codecs if codec.mimeType.lower() == "video/h264"]
            if not h264_codecs:
                logger.warning("No H.264 codecs available in aiortc codec registry")
                return

            h264_rtx = [codec for codec in video_codecs if codec.mimeType.lower() == "video/rtx"]
            fallback = [codec for codec in video_codecs if codec not in h264_codecs and codec not in h264_rtx]
            preferred = h264_codecs + h264_rtx + fallback

            for transceiver in (pc or self.pc).getTransceivers():
                if transceiver.kind == "video":
                    transceiver.setCodecPreferences(preferred)
                    logger.info("Preferred host video codecs: %s", " | ".join(str(codec) for codec in preferred))
        except Exception as e:
            logger.warning(f"Failed to set host H.264 codec preferences: {e}")

    def get_input_datachannel(self):
        return getattr(self, "_input_datachannel", None)

    async def on_disconnect(self):
        logger.warning("Disconnected from signaling server")
        self._signal_authenticated_generation = None
        initialized = getattr(self, "_signal_init_event", None)
        if initialized is not None:
            initialized.set()
        self._signal_generation = getattr(self, "_signal_generation", 0) + 1
        self._advance_authority()
        self._signal_ready = False
        self._active_input_binding = None
        authority = self._capture_authority()
        relay = getattr(self, "relay_streamer", None)
        if relay:
            self.relay_streamer = None
            await relay.stop()
            if not self._authority_matches(authority):
                return
        await self._close_peer_connection(reason='signal-disconnect', reset_offer_state=True)

    async def ensure_connected(self):
        if self._reconnecting:
            return False
        if self.sio and self.sio.connected:
            return True
        self._reconnecting = True
        try:
            logger.warning('Host offline, attempting reconnect...')
            if self.sio:
                try:
                    await self.sio.disconnect()
                except Exception:
                    pass
                self.sio = None
                self.relay_streamer = None
            if not await self.authenticate():
                return False
            return await self.connect()
        finally:
            self._reconnecting = False

    async def run(self):
        logger.info("Starting Host...")

        if not await self.authenticate():
            return
        if not await self.connect():
            return

        logger.info("Host running. Press Ctrl+C to stop.")

        self._resource_sampler = ResourceSampler(os.getpid(), registered_pids={os.getpid()})
        self._runtime_observability = RuntimeObservability(
            read_current_rss=lambda: self._resource_sampler.snapshot()['currentRssMiB'],
            read_peak_rss=lambda: self._resource_sampler.snapshot()['peakRssMiB'],
        )
        # Diagnostics only read already-existing queues; never instantiate input work.
        def input_queue_snapshot(method):
            queue = getattr(self, '_input_admission', None)
            return getattr(queue, method)() if queue is not None else None
        self._runtime_observability.register_queue(
            'inputReliable', lambda: input_queue_snapshot('snapshot'))
        self._runtime_observability.register_queue(
            'inputUnordered', lambda: input_queue_snapshot('unordered_snapshot'))
        def relay_queue_snapshot():
            worker = getattr(getattr(self, 'relay_streamer', None), '_jpeg_worker', None)
            return snapshot_relay_queue(worker)
        self._runtime_observability.register_queue('relayFrames', relay_queue_snapshot)
        self._resource_sampler.start()

        async def monitor_event_loop_lag():
            interval_ns = 1_000_000_000
            deadline = time.monotonic_ns() + interval_ns
            last_emitted_at = time.monotonic_ns()
            while True:
                await asyncio.sleep(max(0.0, (deadline - time.monotonic_ns()) / 1_000_000_000))
                observed_at = time.monotonic_ns()
                self._runtime_observability.observe_loop(deadline, observed_at)
                # Skip missed deadlines without inventing healthy zero samples.
                deadline += (max(0, observed_at - deadline) // interval_ns + 1) * interval_ns
                if observed_at - last_emitted_at >= 5_000_000_000:
                    summary = self._runtime_observability.snapshot(observed_at)['eventLoop']
                    max_lag = summary['max']
                    context = self.build_event_loop_lag_context(
                        lag_ms=summary['last'],
                        sample_count=summary['count'],
                        max_lag_ms=max_lag,
                        task_count=len(asyncio.all_tasks()),
                    )
                    self._update_diagnostic_pressure(context)
                    emit_host_event(
                        logger,
                        event="host_event_loop_lag",
                        message="Host complete sampled event loop window",
                        level="warning" if max_lag > 20 else "info",
                        meta=context,
                    )
                    last_emitted_at = observed_at

        lag_task = asyncio.create_task(monitor_event_loop_lag())

        try:
            while True:
                await asyncio.sleep(1)
                if not self.sio or not self.sio.connected:
                    await self.ensure_connected()
        except KeyboardInterrupt:
            logger.info("Shutting down...")
        finally:
            lag_task.cancel()
            await asyncio.gather(lag_task, return_exceptions=True)
            await self._resource_sampler.close()
            lifecycle_tasks = list(self._input_lifecycle_tasks)
            if lifecycle_tasks:
                await asyncio.gather(*lifecycle_tasks, return_exceptions=True)
            await self.lifecycle_coordinator.shutdown()


if __name__ == "__main__":
    try:
        host = WebRemoteHost()
        try:
            if os.environ.get("WRD_DISABLE_VT_WARMUP") != "1":
                warmup_videotoolbox()
            asyncio.run(host.run())
        except Exception as e:
            logger.error(f"Fatal: {e}", exc_info=True)
            sys.exit(1)
    finally:
        # Run after async lifecycle and fatal messages; no executor join.
        host_log_handler.shutdown()
