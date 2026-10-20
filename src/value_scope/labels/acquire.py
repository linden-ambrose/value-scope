"""M32 marketplace image acquisition for the local label pipeline (docs/m32-plan.md). Python stdlib + Pillow only.

OFF by default: the pipeline builds a :class:`Fetcher` only with ``--fetch`` AND at least one ``--allow-host`` (exact, lowercase
hostnames). Per image, sequentially (one request / connection at a time):

  1. strict URL check (:func:`parse_url`): ``https://`` only, printable ASCII, no userinfo, no IP literal (any spelling: dotted,
     decimal, octal, hex, bracketed IPv6), no trailing-dot / IDN-unicode host, TLD letters (or ``xn--``) only, no port other than
     ``:443``, no fragment, length caps. Query strings are allowed but never logged or persisted;
  2. the host must be in the allow-list (exact match);
  3. ONE resolution (``getaddrinfo``); EVERY returned address must be globally routable (:func:`address_allowed`: ``is_global``
     plus explicit blocks for loopback, private, link-local incl. 169.254.169.254 / fd00:ec2::254, CGNAT 100.64/10, multicast,
     reserved, unspecified, documentation, benchmarking, NAT64 / 6to4 / Teredo and IPv4-mapped IPv6);
  4. connect to the FIRST vetted address (pinned: never resolved again, so DNS rebinding cannot swap the target), TLS with
     certificate + hostname verification (system CAs, TLS >= 1.2), SNI and ``Host`` = the hostname;
  5. ``GET`` with fixed minimal headers via ``http.client`` (no cookies, no credentials, no proxy: ``HTTP(S)_PROXY`` are never
     read, only ``urllib.request`` would), ``Accept-Encoding: identity``;
  6. 301/302/303/307/308 -> at most ``max_redirects`` (3) hops, each ``Location`` re-checked from step 1 with a FRESH vetted
     resolution; any other status than 200 fails;
  7. ``Content-Length`` precheck, then streaming with ``read1`` under the read timeout and the per-image wall clock, aborted past
     the byte cap; encoded bodies are refused;
  8. content: JPEG / PNG / WebP magic bytes + a clean end of stream (JPEG EOI, PNG IEND, RIFF size: rejects truncation and
     appended polyglot payloads), Pillow header dimensions checked against the pixel cap BEFORE any decode, ``verify()`` and a
     full decode with decompression-bomb warnings as errors. ``Content-Type`` is advisory only (never trusted).

Failures raise :class:`FetchError` with a reason code (``REASONS``). Logs / summaries only ever show :func:`url_ref`
(``<host>#<sha256(url)[:12]>``): never the URL, its query, or any response header.

The resolver and the connection factory are injectable (tests). :class:`Replay` (hidden ``--fetch-replay <dir>``, smoke / tests only)
replaces ONLY those two: it serves captured responses keyed by sha256(url) (``<h>.json`` meta + ``<h>.body``); the allow-list,
address checks (against the recorded addresses), redirects, size, content and pixel checks all still run."""
from __future__ import annotations

import hashlib
import http.client
import io
import ipaddress
import json
import re
import socket
import ssl
import struct
import time
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.parse import urljoin, urlsplit

from PIL import Image

from .inputs import DEFAULT_MAX_BYTES, DEFAULT_MAX_PIXELS

REASONS = frozenset({"bad_url", "host_not_allowed", "dns_failed", "dns_blocked", "connect_failed", "tls_error", "timeout",
                     "redirect_unsafe", "http_status", "bad_response", "too_large", "staging_cap", "bad_content", "pixel_cap"})
MAX_URL_LEN = 2048
MAX_HOST_LEN = 253
MAX_ALLOW_HOSTS = 20
MAX_ADDRESSES = 32
REDIRECTS = frozenset({301, 302, 303, 307, 308})
HEADERS = (("User-Agent", "ValueScope-label-fetch/1"), ("Accept", "image/jpeg,image/png,image/webp"),
           ("Accept-Encoding", "identity"), ("Connection", "close"))
CHUNK = 65536
_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_TLD = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$")
_BLOCKS = tuple(ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
    "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
    "::/128", "::1/128", "::ffff:0:0/96", "::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32",
    "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8"))


class FetchError(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason if reason in REASONS else "bad_response"


@dataclass(frozen=True)
class Limits:
    connect_timeout_s: float = 10.0
    read_timeout_s: float = 15.0
    image_wall_s: float = 30.0
    max_bytes: int = DEFAULT_MAX_BYTES
    max_pixels: int = DEFAULT_MAX_PIXELS
    max_redirects: int = 3


# ---------------------------------------------------------------- URL / host / address policy

def host_error(host: str) -> str | None:
    """None when ``host`` is an acceptable DNS hostname (lowercase ASCII, >= 2 labels, letter TLD), else a short reason."""
    if not isinstance(host, str) or not host or len(host) > MAX_HOST_LEN:
        return "host length"
    if host.endswith("."):
        return "trailing dot"
    try:
        ipaddress.ip_address(host)
        return "IP literal"
    except ValueError:
        pass
    labels = host.split(".")
    if len(labels) < 2 or not all(_LABEL.fullmatch(x) for x in labels):
        return "invalid hostname"
    if not _TLD.fullmatch(labels[-1]):
        return "numeric or invalid top-level label (IP spelling?)"
    return None


def parse_url(url: str) -> tuple[str, str]:
    """(hostname, request target) of a strictly valid image URL; raises ValueError with a short, URL-free reason."""
    if not isinstance(url, str) or not 0 < len(url) <= MAX_URL_LEN:
        raise ValueError(f"URL must be a string of 1..{MAX_URL_LEN} characters")
    if any(not 0x21 <= ord(c) <= 0x7E for c in url):
        raise ValueError("URL must be printable ASCII without spaces")
    if "#" in url or "\\" in url:
        raise ValueError("URL must not contain a fragment or backslash")
    if not url.startswith("https://"):
        raise ValueError("URL scheme must be https")
    parts = urlsplit(url)
    netloc = parts.netloc
    if "@" in netloc:
        raise ValueError("URL must not contain userinfo")
    if "[" in netloc or "]" in netloc:
        raise ValueError("URL host must not be an IP literal")
    host, sep, port = netloc.partition(":")
    if sep and port != "443":
        raise ValueError("URL must not name a port other than 443")
    host = host.lower()
    why = host_error(host)
    if why is not None:
        raise ValueError(f"URL host rejected ({why})")
    path = parts.path or "/"
    if not path.startswith("/"):
        raise ValueError("URL path must be absolute")
    target = path + (f"?{parts.query}" if parts.query else "")
    if len(target) > MAX_URL_LEN:
        raise ValueError("URL path too long")
    return host, target


def url_ref(url: str) -> str:
    """The only form in which a URL is ever shown: ``<host>#<sha256(url)[:12]>`` (no path, no query)."""
    h = hashlib.sha256(url.encode("utf-8", "replace")).hexdigest()[:12] if isinstance(url, str) else "0" * 12
    try:
        host = parse_url(url)[0]
    except ValueError:
        host = "invalid"
    return f"{host}#{h}"


def address_allowed(addr: str) -> bool:
    """True only for a globally routable unicast address (see module doc). Scoped (``%if``) addresses are refused."""
    if not isinstance(addr, str) or "%" in addr:
        return False
    try:
        ip = ipaddress.ip_address(addr)
    except ValueError:
        return False
    if ip.version == 6 and (ip.ipv4_mapped is not None or ip.sixtofour is not None or ip.teredo is not None):
        return False
    if (not ip.is_global or ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved
            or ip.is_unspecified):
        return False
    return not any(ip.version == n.version and ip in n for n in _BLOCKS)


def validate_allow_hosts(hosts: list[str]) -> list[str]:
    """Exact, lowercase hostnames (same rules as URL hosts). Raises ValueError."""
    if not hosts or len(hosts) > MAX_ALLOW_HOSTS:
        raise ValueError(f"--allow-host must be given 1..{MAX_ALLOW_HOSTS} times")
    out: list[str] = []
    for h in hosts:
        if not isinstance(h, str) or h != h.lower() or host_error(h) is not None:
            raise ValueError("--allow-host must be an exact lowercase hostname (no scheme, port, path, IP or trailing dot)")
        if h not in out:
            out.append(h)
    return out


# ---------------------------------------------------------------- default (real) transport: never used by the tests

def system_resolver(host: str, port: int, url: str) -> list[str]:  # noqa: ARG001 - url is for the replay resolver
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    return [str(i[4][0]) for i in infos]


def tls_connector(ip: str, port: int, host: str, url: str, connect_timeout: float, read_timeout: float):  # noqa: ARG001
    """TCP to the vetted IP (no DNS: numeric address), then TLS with certificate + hostname verification, SNI = hostname.
    The handshake is deferred: :class:`_Deadline` runs ``do_handshake`` under min(read timeout, time left of the image deadline)
    (certificate + hostname verification are unchanged: they happen in that handshake, before any request byte is sent)."""
    raw = socket.create_connection((ip, port), timeout=connect_timeout)
    try:
        raw.settimeout(read_timeout)
        ctx = ssl.create_default_context()
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        return ctx.wrap_socket(raw, server_hostname=host, do_handshake_on_connect=False)
    except BaseException:
        raw.close()
        raise


class _Deadline:
    """Thin wrapper over the pinned socket: before EVERY blocking op (TLS handshake, sendall, each raw read of the status line,
    headers, chunk lines and body) the socket timeout is set to min(phase timeout, time left of the ONE per-image deadline), and
    the op is refused with ``timeout`` once nothing is left. ``sendall`` of the small fixed request is a single bounded send."""

    def __init__(self, sock, left: Callable[[], float], read_timeout: float):
        self.sock, self._left, self._rt = sock, left, read_timeout

    def _arm(self) -> None:
        self.sock.settimeout(min(self._rt, self._left()))  # _left raises FetchError("timeout") at <= 0

    def do_handshake(self) -> None:
        self._arm()
        self.sock.do_handshake()
        self._left()

    def sendall(self, data) -> None:
        self._arm()
        self.sock.sendall(data)
        self._left()

    def settimeout(self, t) -> None:
        self.sock.settimeout(t)

    def makefile(self, mode: str = "rb", *_a, **_k):
        return io.BufferedReader(_DeadlineRaw(self, self.sock.makefile("rb", buffering=0)))

    def close(self) -> None:
        self.sock.close()


class _DeadlineRaw(io.RawIOBase):
    def __init__(self, owner: _Deadline, inner):
        self.owner, self.inner = owner, inner

    def readable(self):
        return True

    def readinto(self, b):
        self.owner._arm()
        read = getattr(self.inner, "readinto1", None) or self.inner.readinto
        return read(b)

    def close(self):
        try:
            self.inner.close()
        finally:
            super().close()


class _Conn(http.client.HTTPConnection):
    default_port = 443  # Host header = bare hostname

    def __init__(self, host: str, factory: Callable[[], object], left: Callable[[], float], read_timeout: float):
        super().__init__(host, 443)
        self._factory, self._left, self._rt = factory, left, read_timeout
        self.pinned = None

    def connect(self):  # the pinned, already-vetted socket; http.client never resolves anything itself
        raw = self._factory()
        self.sock = self.pinned = _Deadline(raw, self._left, self._rt)
        self._left()  # connect time counts against the image deadline
        if callable(getattr(raw, "do_handshake", None)):  # real TLS: handshake bounded by the same deadline
            self.pinned.do_handshake()


# ---------------------------------------------------------------- fetcher

class Fetcher:
    def __init__(self, allow_hosts: list[str], *, resolver=system_resolver, connector=tls_connector, limits: Limits | None = None,
                 clock: Callable[[], float] = time.monotonic, replay: bool = False):
        self.allow = frozenset(validate_allow_hosts(list(allow_hosts)))
        self.resolver, self.connector, self.clock = resolver, connector, clock
        self.limits = limits or Limits()
        self.replay = replay
        self.requests = 0

    def fetch(self, url: str, dst: Path, *, max_bytes: int | None = None) -> dict:
        """Download one image into ``dst`` (created exclusively; removed on any failure). Returns {bytes, ms, ext, redirects}."""
        lim = self.limits
        cap = lim.max_bytes if max_bytes is None else min(lim.max_bytes, max_bytes)
        t0 = self.clock()
        deadline = t0 + lim.image_wall_s
        current, hops = url, 0
        try:
            while True:
                try:
                    host, target = parse_url(current)
                except ValueError:
                    raise FetchError("bad_url" if hops == 0 else "redirect_unsafe") from None
                if host not in self.allow:
                    raise FetchError("host_not_allowed" if hops == 0 else "redirect_unsafe")
                ip = self._vetted(host, current, deadline)
                status, location, n = self._get(host, ip, target, current, dst, cap, deadline)
                if status in REDIRECTS:
                    if location is None:
                        raise FetchError("http_status")
                    hops += 1
                    if hops > lim.max_redirects:
                        raise FetchError("redirect_unsafe")
                    try:
                        current = urljoin(current, location)  # still fully re-validated from the top of the loop
                    except ValueError:
                        raise FetchError("redirect_unsafe") from None
                    continue
                if status != 200:
                    raise FetchError("http_status")
                break
            ext = check_image(dst, lim.max_pixels)
        except BaseException as exc:
            dst.unlink(missing_ok=True)
            if isinstance(exc, FetchError):
                raise
            if not isinstance(exc, Exception):  # KeyboardInterrupt / SystemExit / other BaseException: never swallowed
                raise
            raise FetchError(_map_error(exc) or "bad_response") from None
        return {"bytes": n, "ms": int(round((self.clock() - t0) * 1000)), "ext": ext, "redirects": hops}

    def _vetted(self, host: str, url: str, deadline: float) -> str:
        try:
            addrs = list(dict.fromkeys(self.resolver(host, 443, url)))[:MAX_ADDRESSES]
        except (OSError, UnicodeError):
            raise FetchError("dns_failed") from None
        # the stdlib resolver (getaddrinfo) cannot be given a timeout: the image deadline is checked right after it instead
        self._remaining(deadline)
        if not addrs:
            raise FetchError("dns_failed")
        if not all(address_allowed(a) for a in addrs):  # ANY non-global address taints the whole answer
            raise FetchError("dns_blocked")
        return addrs[0]

    def _remaining(self, deadline: float) -> float:
        left = deadline - self.clock()
        if left <= 0:
            raise FetchError("timeout")
        return left

    def _get(self, host: str, ip: str, target: str, url: str, dst: Path, cap: int, deadline: float) -> tuple[int, str | None, int]:
        lim = self.limits
        self._remaining(deadline)  # redirects share this ONE deadline: no fresh budget per hop
        self.requests += 1

        def connect():  # connect / TLS timeouts are capped by the time left when the connection is actually opened
            left = self._remaining(deadline)
            return self.connector(ip, 443, host, url, min(lim.connect_timeout_s, left), min(lim.read_timeout_s, left))
        conn = _Conn(host, connect, lambda: self._remaining(deadline), lim.read_timeout_s)
        resp = None
        try:
            conn.putrequest("GET", target, skip_accept_encoding=True)
            for k, v in HEADERS:
                conn.putheader(k, v)
            conn.endheaders()
            resp = conn.getresponse()
            if resp.status != 200:
                loc = resp.getheader("Location") if resp.status in REDIRECTS else None
                return resp.status, loc, 0
            enc = (resp.getheader("Content-Encoding") or "identity").strip().lower()
            if enc != "identity":
                raise FetchError("bad_content")
            cl = resp.getheader("Content-Length")
            expected = None
            if cl is not None:
                if not (cl.isascii() and cl.isdigit() and len(cl) <= 12):  # no Unicode digits, signs, spaces or huge strings
                    raise FetchError("bad_response")
                expected = int(cl)
                if expected > cap:
                    raise FetchError("too_large")
            n = 0
            with open(dst, "xb") as f:
                while True:
                    chunk = resp.read1(CHUNK)  # every raw read is armed by _Deadline
                    if not chunk:
                        break
                    n += len(chunk)
                    if n > cap:
                        raise FetchError("too_large")
                    f.write(chunk)
                    self._remaining(deadline)
            if expected is not None and n != expected:  # early EOF (or framing mismatch): truncated
                raise FetchError("bad_response")
            if n == 0:
                raise FetchError("bad_content")
            return 200, None, n
        finally:
            if resp is not None:  # detached from conn on "Connection: close": closed explicitly (also on timeout)
                resp.close()
            conn.close()
            if conn.pinned is not None:  # http.client detaches the socket on "Connection: close"
                conn.pinned.close()


def _map_error(exc: BaseException) -> str | None:
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return "timeout"
    if isinstance(exc, (ssl.SSLError, ssl.CertificateError)):
        return "tls_error"
    if isinstance(exc, http.client.HTTPException):
        return "bad_response"
    if isinstance(exc, OSError):
        return "connect_failed"
    return None


# ---------------------------------------------------------------- content checks

_FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp"}


def sniff(head: bytes) -> str | None:
    if head.startswith(b"\xff\xd8\xff"):
        return "JPEG"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "PNG"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "WEBP"
    return None


def check_image(path: Path, max_pixels: int) -> str:
    """Staged file extension for a clean JPEG / PNG / WebP within the pixel cap; raises FetchError(bad_content | pixel_cap)."""
    size = path.stat().st_size
    with open(path, "rb") as f:
        head = f.read(16)
        f.seek(max(0, size - 12))
        tail = f.read(12)
    fmt = sniff(head)
    if fmt is None:
        raise FetchError("bad_content")
    if fmt == "JPEG" and not tail.endswith(b"\xff\xd9"):
        raise FetchError("bad_content")  # truncated, or data appended after the image (polyglot)
    if fmt == "PNG" and not tail.endswith(b"IEND\xaeB`\x82"):
        raise FetchError("bad_content")
    if fmt == "WEBP" and struct.unpack("<I", head[4:8])[0] + 8 != size:
        raise FetchError("bad_content")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path, formats=[fmt]) as im:  # header only
                w, h = im.size
                if im.format != fmt or w <= 0 or h <= 0:
                    raise FetchError("bad_content")
                if w * h > max_pixels:
                    raise FetchError("pixel_cap")
                im.verify()
            with Image.open(path, formats=[fmt]) as im:
                im.load()
    except FetchError:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise FetchError("pixel_cap") from None
    except Exception:  # noqa: BLE001 - any decoder failure is bad content
        raise FetchError("bad_content") from None
    return _FORMATS[fmt]


# ---------------------------------------------------------------- replay transport (hidden --fetch-replay; smoke / tests only)

REPLAY_HEADERS = ("content-type", "content-length", "content-encoding")
MAX_REPLAY_META = 64 * 1024
MAX_REPLAY_BODY = 64 * 1024 * 1024


def url_key(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()


class Replay:
    """Captured responses: ``<sha256(url)>.json`` = {status, headers?: {content-type, content-length, content-encoding},
    redirect?: Location, addresses: [ip, ...], stall_after_bytes?: int} and ``<sha256(url)>.body``. Stands in for DNS
    (the recorded addresses, still vetted) and the socket/TLS layer (a canned HTTP/1.1 response parsed by http.client)."""

    def __init__(self, root: Path):
        self.root = root

    def meta(self, url: str) -> dict | None:
        p = self.root / f"{url_key(url)}.json"
        try:
            if p.stat().st_size > MAX_REPLAY_META:
                return None
            m = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return m if isinstance(m, dict) else None

    def resolver(self, host: str, port: int, url: str) -> list[str]:  # noqa: ARG002
        m = self.meta(url)
        addrs = m.get("addresses") if m else None
        if not isinstance(addrs, list) or not all(isinstance(a, str) for a in addrs):
            raise socket.gaierror(socket.EAI_NONAME, "not recorded")
        return list(addrs)

    def connector(self, ip: str, port: int, host: str, url: str, connect_timeout: float, read_timeout: float):  # noqa: ARG002
        m = self.meta(url)
        if m is None or ip not in (m.get("addresses") or []):
            raise ConnectionRefusedError("not recorded")
        return _ReplaySocket(self, m, url)


class _Stall(io.RawIOBase):
    def __init__(self, data: bytes, stall_after: int | None):
        self.data, self.pos, self.stall = data, 0, stall_after

    def readable(self):
        return True

    def readinto(self, b):
        if self.stall is not None and self.pos >= self.stall:
            raise TimeoutError("replay stall")
        end = len(self.data) if self.stall is None else min(len(self.data), self.stall)
        n = min(len(b), end - self.pos, 8192)
        b[:n] = self.data[self.pos:self.pos + n]
        self.pos += n
        return n


class _ReplaySocket:
    def __init__(self, replay: Replay, meta: dict, url: str):
        self.replay, self.m, self.url, self.sent = replay, meta, url, b""

    def settimeout(self, _t):
        pass

    def sendall(self, data: bytes):
        self.sent += bytes(data)

    def close(self):
        pass

    def makefile(self, mode: str = "rb", *_a, **_k):
        _, target = parse_url(self.url)
        if not self.sent.startswith(f"GET {target} HTTP/1.1\r\n".encode()):
            raise ConnectionResetError("replay request mismatch")
        m = self.m
        status = int(m.get("status", 200))
        body = b""
        if status == 200:
            p = self.replay.root / f"{url_key(self.url)}.body"
            try:
                if p.stat().st_size > MAX_REPLAY_BODY:
                    raise ConnectionResetError("replay body too large")
                body = p.read_bytes()
            except FileNotFoundError:
                body = b""
        hdrs = {k.lower(): str(v) for k, v in (m.get("headers") or {}).items() if k.lower() in REPLAY_HEADERS}
        hdrs.setdefault("content-length", str(len(body)))
        if isinstance(m.get("redirect"), str):
            hdrs["location"] = m["redirect"]
        head = f"HTTP/1.1 {status} X\r\n" + "".join(f"{k}: {v}\r\n" for k, v in hdrs.items()) + "\r\n"
        return io.BufferedReader(_Stall(head.encode("latin-1") + body, _stall(m, len(head))))


def _stall(m: dict, head_len: int) -> int | None:
    s = m.get("stall_after_bytes")
    return head_len + s if isinstance(s, int) and not isinstance(s, bool) and s >= 0 else None


def replay_fetcher(root: Path, allow_hosts: list[str], limits: Limits | None = None) -> Fetcher:
    r = Replay(root)
    return Fetcher(allow_hosts, resolver=r.resolver, connector=r.connector, limits=limits, replay=True)
