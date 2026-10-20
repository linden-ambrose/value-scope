"""M32 acquisition adapter (value_scope/labels/acquire.py). NO real network: every test injects a fake resolver + connection factory
(or the replay transport), and an autouse guard makes any real socket / DNS use fail the test."""
from __future__ import annotations

import io
import json
import socket
import ssl
import struct
import zlib
from pathlib import Path

import pytest
from PIL import Image

from value_scope.labels import acquire as A

HOST = "img.example.com"
PUBLIC = "93.184.216.34"
PUBLIC6 = "2606:2800:220:1:248:1893:25c8:1946"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("real network use attempted")
    monkeypatch.setattr(socket, "create_connection", boom)
    monkeypatch.setattr(socket, "getaddrinfo", boom)
    monkeypatch.setattr(socket.socket, "connect", boom)
    monkeypatch.setattr(socket.socket, "connect_ex", boom)


def img(fmt: str = "PNG", size=(64, 48)) -> bytes:
    b = io.BytesIO()
    Image.effect_noise(size, 50).convert("RGB").save(b, fmt)
    return b.getvalue()


def resp(status: int = 200, body: bytes = b"", headers: dict | None = None, *, cl: bool = True, stall_after: int | None = None):
    h = dict(headers or {})
    if cl and status == 200:
        h.setdefault("Content-Length", str(len(body)))
    head = f"HTTP/1.1 {status} X\r\n" + "".join(f"{k}: {v}\r\n" for k, v in h.items()) + "\r\n"
    return head.encode("latin-1") + body, (None if stall_after is None else len(head) + stall_after)


class Net:
    """Fake DNS + server. dns[host] = list of answers (one consumed per resolution, the last one repeats)."""

    def __init__(self):
        self.dns: dict[str, list[list[str]]] = {}
        self.routes: dict[tuple[str, str], tuple[bytes, int | None]] = {}
        self.resolves: list[str] = []
        self.connects: list[tuple[str, int, str]] = []
        self.requests: list[bytes] = []
        self.connect_error: BaseException | None = None

    def resolver(self, host, port, url):
        self.resolves.append(host)
        answers = self.dns.get(host)
        if not answers:
            raise socket.gaierror(socket.EAI_NONAME, "no such host")
        return answers.pop(0) if len(answers) > 1 else answers[0]

    def connector(self, ip, port, host, url, ct, rt):
        self.connects.append((ip, port, host))
        if self.connect_error is not None:
            raise self.connect_error
        return _Sock(self, host)


class _Stream(io.RawIOBase):
    def __init__(self, data, stall):
        self.data, self.pos, self.stall = data, 0, stall

    def readable(self):
        return True

    def readinto(self, b):
        if self.stall is not None and self.pos >= self.stall:
            raise socket.timeout("timed out")
        end = len(self.data) if self.stall is None else min(self.stall, len(self.data))
        n = min(len(b), end - self.pos, 4096)
        b[:n] = self.data[self.pos:self.pos + n]
        self.pos += n
        return n


class _Sock:
    def __init__(self, net, host):
        self.net, self.host, self.sent = net, host, b""

    def settimeout(self, t):
        pass

    def sendall(self, d):
        self.sent += bytes(d)

    def close(self):
        pass

    def makefile(self, mode="rb", *a, **k):
        self.net.requests.append(self.sent)
        target = self.sent.split(b" ")[1].decode()
        data, stall = self.net.routes[(self.host, target)]
        return io.BufferedReader(_Stream(data, stall))


def fetcher(net: Net, hosts=(HOST,), **lim) -> A.Fetcher:
    return A.Fetcher(list(hosts), resolver=net.resolver, connector=net.connector, limits=A.Limits(**lim) if lim else None)


def ok_net(body: bytes | None = None, path: str = "/i/a.png?sig=Q1") -> Net:
    n = Net()
    n.dns[HOST] = [[PUBLIC]]
    n.routes[(HOST, path)] = resp(200, img() if body is None else body, {"Content-Type": "image/png"})
    return n


def reason(f: A.Fetcher, url: str, dst: Path) -> str:
    with pytest.raises(A.FetchError) as e:
        f.fetch(url, dst)
    assert not dst.exists()  # partial downloads never survive a failure
    return e.value.reason


# ---------------------------------------------------------------- URL / host / address policy

@pytest.mark.parametrize("url", [
    "http://img.example.com/a.png", "HTTPS://img.example.com/a.png", "ftp://img.example.com/a", "https://user:pw@img.example.com/a",
    "https://img.example.com:8443/a", "https://img.example.com:/a", "https://img.example.com/a#frag", "https://img.example.com/a b",
    "https://127.0.0.1/a", "https://[::1]/a", "https://[::ffff:127.0.0.1]/a", "https://2130706433/a", "https://0177.0.0.1/a",
    "https://0x7f.0.0.1/a", "https://0x7f000001/a", "https://127.1/a", "https://10.0.0.1/a", "https://169.254.169.254/latest",
    "https://localhost/a", "https://img.example.com./a", "https://exämple.com/a", "https://img.example.com\\@evil.com/a",
    "https://img.example.com/" + "a" * 2100, "https:///a", "https://-bad.example.com/a", "https://a..example.com/a", "",
])
def test_parse_url_rejects_unsafe_urls(url):
    with pytest.raises(ValueError) as e:
        A.parse_url(url)
    assert "example" not in str(e.value) and "169.254" not in str(e.value)  # the URL itself is never echoed


def test_parse_url_accepts_https_with_query_and_default_port_and_punycode():
    assert A.parse_url("https://img.example.com/i/a.jpg?sig=abc&x=1") == ("img.example.com", "/i/a.jpg?sig=abc&x=1")
    assert A.parse_url("https://IMG.Example.com:443/a") == ("img.example.com", "/a")
    assert A.parse_url("https://xn--nxasmq6b.example.com")[1] == "/"


@pytest.mark.parametrize("addr", [
    "127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "100.127.255.254", "0.0.0.0", "0.1.2.3", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255", "192.0.2.5", "198.18.0.1",
    "::", "::1", "fc00::1", "fd00:ec2::254", "fe80::1", "fe80::1%eth0", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8",
    "64:ff9b::7f00:1", "2002:7f00:1::1", "2001::1", "2001:db8::1", "::127.0.0.1", "not-an-ip", "",
])
def test_address_policy_blocks_every_non_global_address(addr):
    assert A.address_allowed(addr) is False


@pytest.mark.parametrize("addr", [PUBLIC, "8.8.8.8", "151.101.1.1", PUBLIC6, "2a00:1450:4001:80b::200e"])
def test_address_policy_allows_global_unicast(addr):
    assert A.address_allowed(addr) is True


@pytest.mark.parametrize("bad", [[], ["M.Media-Amazon.com"], ["https://img.example.com"], ["img.example.com:443"], ["1.2.3.4"],
                                 ["img.example.com."], ["*.example.com"], ["localhost"], ["img.example.com/x"], ["a.example.com"] * 1 + ["x"]])
def test_allow_hosts_must_be_exact_lowercase_hostnames(bad):
    with pytest.raises(ValueError):
        A.validate_allow_hosts(bad)


def test_url_ref_hides_path_and_query():
    ref = A.url_ref("https://img.example.com/private/p.png?token=SECRET")
    assert ref.startswith("img.example.com#") and len(ref.split("#")[1]) == 12 and "SECRET" not in ref and "private" not in ref


# ---------------------------------------------------------------- fetch: allow-list, DNS, pinning, TLS, headers

def test_successful_fetch_pins_the_vetted_ip_and_sends_minimal_headers(tmp_path, monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://10.9.9.9:3128")  # never read
    monkeypatch.setenv("https_proxy", "http://10.9.9.9:3128")
    n = ok_net()
    got = fetcher(n).fetch("https://img.example.com/i/a.png?sig=Q1", tmp_path / "x.part")
    assert got["ext"] == ".png" and got["bytes"] == (tmp_path / "x.part").stat().st_size and got["redirects"] == 0
    assert n.connects == [(PUBLIC, 443, HOST)] and n.resolves == [HOST]
    req = n.requests[0].decode()
    assert req.startswith("GET /i/a.png?sig=Q1 HTTP/1.1\r\n") and f"Host: {HOST}\r\n" in req and "Accept-Encoding: identity" in req
    assert not any(h in req.lower() for h in ("cookie", "authorization", "proxy", "referer"))


def test_host_not_on_the_allow_list_is_never_resolved(tmp_path):
    n = ok_net()
    for url in ("https://evil.example.com/a.png", "https://img.example.com.evil.com/a.png", "https://sub.img.example.com/a.png"):
        assert reason(fetcher(n), url, tmp_path / "x") == "host_not_allowed"
    assert n.resolves == [] and n.connects == []


@pytest.mark.parametrize("answer", [["127.0.0.1"], ["10.0.0.7"], ["169.254.169.254"], ["::1"], ["fd00:ec2::254"], ["fe80::1"],
                                    ["::ffff:127.0.0.1"], ["100.64.1.1"], ["0.0.0.0"], [PUBLIC, "192.168.0.10"], [PUBLIC6, "fc00::5"]])
def test_any_non_global_resolved_address_blocks_the_request(tmp_path, answer):
    n = ok_net()
    n.dns[HOST] = [answer]
    assert reason(fetcher(n), "https://img.example.com/i/a.png?sig=Q1", tmp_path / "x") == "dns_blocked"
    assert n.connects == []


def test_dns_failure_and_empty_answer(tmp_path):
    n = ok_net()
    n.dns[HOST] = []
    assert reason(fetcher(n), "https://img.example.com/i/a.png?sig=Q1", tmp_path / "x") == "dns_failed"


def test_dns_rebinding_cannot_swap_the_pinned_target(tmp_path):
    n = ok_net()
    n.dns[HOST] = [[PUBLIC], ["127.0.0.1"]]  # first answer public, any later one private
    fetcher(n).fetch("https://img.example.com/i/a.png?sig=Q1", tmp_path / "x")
    assert n.resolves == [HOST] and n.connects == [(PUBLIC, 443, HOST)]  # one resolution, connected to that exact vetted IP
    # a redirect hop resolves afresh and is vetted again: the rebound private answer is refused
    n2 = Net()
    n2.dns[HOST] = [[PUBLIC], ["127.0.0.1"]]
    n2.routes[(HOST, "/a")] = resp(302, headers={"Location": "/b"})
    n2.routes[(HOST, "/b")] = resp(200, img())
    assert reason(fetcher(n2), "https://img.example.com/a", tmp_path / "y") == "dns_blocked"
    assert [c[0] for c in n2.connects] == [PUBLIC]


@pytest.mark.parametrize("exc,why", [(ssl.SSLCertVerificationError("bad cert"), "tls_error"), (ssl.SSLError("handshake"), "tls_error"),
                                     (ConnectionRefusedError(), "connect_failed"), (socket.timeout(), "timeout")])
def test_connect_and_tls_errors(tmp_path, exc, why):
    n = ok_net()
    n.connect_error = exc
    assert reason(fetcher(n), "https://img.example.com/i/a.png?sig=Q1", tmp_path / "x") == why


def test_real_connector_verifies_certificates_and_uses_sni(monkeypatch):
    seen = {}

    class Raw:
        def settimeout(self, t):
            seen["timeout"] = t

        def close(self):
            seen["closed"] = True

    def fake_cc(addr, timeout):
        seen["addr"], seen["ct"] = addr, timeout
        return Raw()

    def fake_wrap(self, sock, server_hostname=None, **k):
        seen["sni"], seen["verify"], seen["check"] = server_hostname, self.verify_mode, self.check_hostname
        return sock
    monkeypatch.setattr(socket, "create_connection", fake_cc)
    monkeypatch.setattr(ssl.SSLContext, "wrap_socket", fake_wrap)
    A.tls_connector(PUBLIC, 443, HOST, "https://img.example.com/x", 3.0, 7.0)
    assert seen["addr"] == (PUBLIC, 443) and seen["sni"] == HOST and seen["verify"] == ssl.CERT_REQUIRED and seen["check"] is True
    assert seen["ct"] == 3.0 and seen["timeout"] == 7.0


# ---------------------------------------------------------------- redirects

def _redirect_net(location: str) -> Net:
    n = ok_net()
    n.dns["other.example.org"] = [[PUBLIC]]
    n.dns["evil.example.org"] = [["10.0.0.1"]]
    n.routes[(HOST, "/r")] = resp(301, headers={"Location": location})
    return n


@pytest.mark.parametrize("loc,why", [("https://other.example.org/a.png", "redirect_unsafe"), ("http://img.example.com/i/a.png?sig=Q1", "redirect_unsafe"),
                                     ("https://127.0.0.1/a.png", "redirect_unsafe"), ("https://img.example.com:8080/a", "redirect_unsafe"),
                                     ("https://user@img.example.com/a", "redirect_unsafe")])
def test_redirect_targets_are_revalidated(tmp_path, loc, why):
    n = _redirect_net(loc)
    assert reason(fetcher(n), "https://img.example.com/r", tmp_path / "x") == why
    assert len(n.connects) == 1


def test_redirect_to_an_allowed_host_resolving_privately_is_blocked(tmp_path):
    n = _redirect_net("https://evil.example.org/a.png")
    assert reason(fetcher(n, hosts=(HOST, "evil.example.org")), "https://img.example.com/r", tmp_path / "x") == "dns_blocked"
    assert len(n.connects) == 1


def test_up_to_three_redirects_then_refused(tmp_path):
    n = ok_net()
    for k in range(4):
        n.routes[(HOST, f"/h{k}")] = resp(302 if k % 2 else 307, headers={"Location": f"/h{k + 1}"})
    n.routes[(HOST, "/h3")] = resp(308, headers={"Location": "/i/a.png?sig=Q1"})
    got = fetcher(n).fetch("https://img.example.com/h1", tmp_path / "ok")  # h1 -> h2 -> h3 -> final: 3 redirects
    assert got["redirects"] == 3
    assert reason(fetcher(n), "https://img.example.com/h0", tmp_path / "x") == "redirect_unsafe"  # 4 redirects
    n.routes[(HOST, "/loop")] = resp(302, headers={"Location": "/loop"})
    assert reason(fetcher(n), "https://img.example.com/loop", tmp_path / "y") == "redirect_unsafe"


@pytest.mark.parametrize("status", [204, 206, 304, 403, 404, 500, 503])
def test_only_status_200_is_accepted(tmp_path, status):
    n = ok_net()
    n.routes[(HOST, "/s")] = resp(status, b"")
    assert reason(fetcher(n), "https://img.example.com/s", tmp_path / "x") == "http_status"


def test_redirect_without_location_fails(tmp_path):
    n = ok_net()
    n.routes[(HOST, "/s")] = resp(302)
    assert reason(fetcher(n), "https://img.example.com/s", tmp_path / "x") == "http_status"


# ---------------------------------------------------------------- size, time, content

def test_size_cap_with_content_length_aborts_before_streaming(tmp_path):
    n = ok_net(body=img(size=(400, 400)))
    assert reason(fetcher(n, max_bytes=1000), "https://img.example.com/i/a.png?sig=Q1", tmp_path / "x") == "too_large"


def test_size_cap_without_content_length_aborts_while_streaming(tmp_path):
    n = ok_net()
    n.routes[(HOST, "/big")] = resp(200, img(size=(400, 400)), {"Connection": "close"}, cl=False)
    assert reason(fetcher(n, max_bytes=5000), "https://img.example.com/big", tmp_path / "x") == "too_large"
    n.routes[(HOST, "/lie")] = resp(200, img(size=(400, 400)), {"Content-Length": "100"})  # lying length: truncated -> bad content
    assert reason(fetcher(n, max_bytes=5000), "https://img.example.com/lie", tmp_path / "y") == "bad_content"


def test_caller_cap_is_applied(tmp_path):
    n = ok_net(body=img(size=(200, 200)))
    with pytest.raises(A.FetchError) as e:
        fetcher(n).fetch("https://img.example.com/i/a.png?sig=Q1", tmp_path / "x", max_bytes=100)
    assert e.value.reason == "too_large"


def test_slow_read_times_out(tmp_path):
    n = ok_net()
    n.routes[(HOST, "/slow")] = resp(200, img(), stall_after=10)
    assert reason(fetcher(n), "https://img.example.com/slow", tmp_path / "x") == "timeout"


def test_per_image_wall_clock(tmp_path):
    n = ok_net(body=img(size=(300, 300)))
    t = [0.0]

    def clock():
        t[0] += 1.0
        return t[0]
    f = A.Fetcher([HOST], resolver=n.resolver, connector=n.connector, limits=A.Limits(image_wall_s=5.0), clock=clock)
    assert reason(f, "https://img.example.com/i/a.png?sig=Q1", tmp_path / "x") == "timeout"


def test_encoded_bodies_are_refused(tmp_path):
    n = ok_net()
    n.routes[(HOST, "/gz")] = resp(200, zlib.compress(img()), {"Content-Encoding": "gzip"})
    assert reason(fetcher(n), "https://img.example.com/gz", tmp_path / "x") == "bad_content"


def _png_with_size(w: int, h: int) -> bytes:
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00" * 16)) + chunk(b"IEND", b""))


def _bodies() -> dict[str, bytes]:
    jpg, png = img("JPEG"), img("PNG")
    return {"html": b"<!doctype html><html><body>not an image</body></html>", "empty": b"", "gif": b"GIF89a" + b"\x00" * 64,
            "truncated_jpeg": jpg[: len(jpg) // 2], "truncated_png": png[:-30], "polyglot_png_html": png + b"<html><script>x</script>",
            "polyglot_jpeg_zip": jpg + b"PK\x03\x04" + b"\x00" * 40, "svg": b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            "jpeg_magic_garbage": b"\xff\xd8\xff\xe0" + b"\x00" * 200 + b"\xff\xd9", "riff_not_webp": b"RIFF\x10\x00\x00\x00WAVEfmt "}


@pytest.mark.parametrize("name", list(_bodies()))
def test_bad_content_is_refused_whatever_the_content_type(tmp_path, name):
    n = ok_net()
    n.routes[(HOST, "/c")] = resp(200, _bodies()[name], {"Content-Type": "image/jpeg"})
    assert reason(fetcher(n), "https://img.example.com/c", tmp_path / "x") == "bad_content"


def test_pixel_bomb_is_refused_from_the_header(tmp_path):
    n = ok_net()
    n.routes[(HOST, "/bomb")] = resp(200, _png_with_size(100_000, 100_000))
    assert reason(fetcher(n), "https://img.example.com/bomb", tmp_path / "x") == "pixel_cap"
    n.routes[(HOST, "/big")] = resp(200, img(size=(120, 120)))
    assert reason(fetcher(n, max_pixels=10_000), "https://img.example.com/big", tmp_path / "y") == "pixel_cap"


@pytest.mark.parametrize("fmt,ext", [("JPEG", ".jpg"), ("PNG", ".png"), ("WEBP", ".webp")])
def test_jpeg_png_webp_accepted_and_content_type_is_advisory(tmp_path, fmt, ext):
    n = ok_net()
    n.routes[(HOST, "/f")] = resp(200, img(fmt), {"Content-Type": "text/html"})
    assert fetcher(n).fetch("https://img.example.com/f", tmp_path / "x")["ext"] == ext


# ---------------------------------------------------------------- replay transport (all checks still run)

def _record(d: Path, url: str, body: bytes | None, **meta) -> None:
    k = A.url_key(url)
    meta.setdefault("addresses", [PUBLIC])
    (d / f"{k}.json").write_text(json.dumps(meta))
    if body is not None:
        (d / f"{k}.body").write_bytes(body)


def test_replay_runs_every_check(tmp_path):
    d = tmp_path / "replay"
    d.mkdir()
    u_ok, u_red, u_priv, u_html, u_big, u_slow = (f"https://img.example.com/{x}?sig=S" for x in ("ok", "red", "priv", "html", "big", "slow"))
    _record(d, u_ok, img(), status=200, headers={"Content-Type": "image/png"})
    _record(d, u_red, None, status=302, redirect="https://other.example.org/x")
    _record(d, u_priv, img(), status=200, addresses=[PUBLIC, "10.1.1.1"])
    _record(d, u_html, b"<html></html>", status=200)
    _record(d, u_big, img(size=(300, 300)), status=200)
    _record(d, u_slow, img(), status=200, stall_after_bytes=5)
    f = A.replay_fetcher(d, [HOST])
    assert f.replay and f.fetch(u_ok, tmp_path / "a")["ext"] == ".png"
    assert reason(f, u_red, tmp_path / "b") == "redirect_unsafe"
    assert reason(f, u_priv, tmp_path / "c") == "dns_blocked"
    assert reason(f, u_html, tmp_path / "d") == "bad_content"
    assert reason(f, u_slow, tmp_path / "e") == "timeout"
    assert reason(f, "https://img.example.com/unrecorded", tmp_path / "f") == "dns_failed"
    assert reason(f, "https://other.example.org/x", tmp_path / "g") == "host_not_allowed"
    assert reason(A.replay_fetcher(d, [HOST], A.Limits(max_bytes=2000)), u_big, tmp_path / "h") == "too_large"


# ---------------------------------------------------------------- M32 QA corrections: malformed responses, one hard deadline

U = "https://img.example.com/i/a.png?sig=Q1"


@pytest.mark.parametrize("cl", ["\u00b2", "\u00b9\u00b2", "\u0661\u0662".encode().decode("latin-1"), "9" * 5000, "9" * 13, "-1", "+12",
                                "1 2", "0x10", "12a", "1_000", "1\u00a02"])
def test_malformed_content_length_is_a_fetch_error_never_a_crash(tmp_path, cl):
    n = ok_net()
    n.routes[(HOST, "/cl")] = resp(200, img(), {"Content-Length": cl})
    assert reason(fetcher(n), "https://img.example.com/cl", tmp_path / "x") == "bad_response"


def test_truncated_body_with_valid_content_length_fails(tmp_path):
    body = img()
    n = ok_net()
    n.routes[(HOST, "/t")] = resp(200, body, {"Content-Length": str(len(body) + 500)})  # early EOF
    assert reason(fetcher(n), "https://img.example.com/t", tmp_path / "x") == "bad_response"


@pytest.mark.parametrize("loc", ["https://[x/y", "https://[::1/a", "https://[::1]/a.png"])
def test_malformed_redirect_location_is_redirect_unsafe(tmp_path, loc):
    n = _redirect_net(loc)
    assert reason(fetcher(n), "https://img.example.com/r", tmp_path / "x") == "redirect_unsafe"
    assert len(n.connects) == 1


@pytest.mark.parametrize("exc", [RuntimeError("boom"), ZeroDivisionError(), AttributeError("x"), LookupError("y")])
def test_unexpected_connector_exception_is_mapped(tmp_path, exc):
    n = ok_net()
    n.connect_error = exc
    assert reason(fetcher(n), U, tmp_path / "x") == "bad_response"


def test_unexpected_parser_or_content_exception_is_mapped(tmp_path, monkeypatch):
    def broken(*a, **k):
        raise RuntimeError("parser exploded")
    monkeypatch.setattr(A, "check_image", broken)
    assert reason(fetcher(ok_net()), U, tmp_path / "x") == "bad_response"
    monkeypatch.undo()
    monkeypatch.setattr(A.http.client.HTTPResponse, "begin", broken)
    assert reason(fetcher(ok_net()), U, tmp_path / "y") == "bad_response"


@pytest.mark.parametrize("exc", [KeyboardInterrupt(), SystemExit(3)])
def test_keyboard_interrupt_and_system_exit_still_propagate(tmp_path, exc):
    n = ok_net()
    n.connect_error = exc
    with pytest.raises(type(exc)):
        fetcher(n).fetch(U, tmp_path / "x")
    assert not (tmp_path / "x").exists()


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


class _Drip(io.RawIOBase):
    """1 byte per read, each read taking ``step`` seconds of the fake clock (never more than the armed socket timeout)."""

    def __init__(self, data, sock, step):
        self.data, self.pos, self.sock, self.step = data, 0, sock, step

    def readable(self):
        return True

    def readinto(self, b):
        if self.step > self.sock.timeout:
            self.sock.clock.t += self.sock.timeout
            raise socket.timeout("timed out")
        self.sock.clock.t += self.step
        if self.pos >= len(self.data):
            return 0
        b[:1] = self.data[self.pos:self.pos + 1]
        self.pos += 1
        return 1


class _TimedSock(_Sock):
    def __init__(self, net, host, clock, *, step=0.0, handshake_s=None):
        super().__init__(net, host)
        self.clock, self.step, self.handshake_s = clock, step, handshake_s
        self.timeout, self.timeouts, self.closed = None, [], False
        if handshake_s is not None:
            self.do_handshake = self._handshake

    def settimeout(self, t):
        self.timeout = t
        self.timeouts.append(t)

    def _handshake(self):  # a server that never completes TLS: blocks for the armed timeout, then times out
        wait = min(self.handshake_s, self.timeout)
        self.clock.t += wait
        if wait < self.handshake_s:
            raise socket.timeout("handshake timed out")

    def close(self):
        self.closed = True

    def makefile(self, mode="rb", *a, **k):
        self.net.requests.append(self.sent)
        data, _ = self.net.routes[(self.host, self.sent.split(b" ")[1].decode())]
        return io.BufferedReader(_Drip(data, self, self.step))


def _timed(n: Net, clock: Clock, wall: float, *, hop_s: float = 0.0, **sock):
    socks = []

    def connector(ip, port, host, url, ct, rt):  # each connect takes hop_s of the fake clock
        n.connects.append((ip, port, host))
        clock.t += hop_s
        socks.append(_TimedSock(n, host, clock, **sock))
        return socks[-1]
    f = A.Fetcher([HOST], resolver=n.resolver, connector=connector, limits=A.Limits(image_wall_s=wall), clock=clock)
    return f, socks


def test_slow_header_drip_hits_the_one_deadline_and_closes_the_socket(tmp_path):
    clock = Clock()
    f, socks = _timed(ok_net(), clock, 5.0, step=1.0)  # every byte is "fast" (1 s < 15 s read timeout); the total is not
    assert reason(f, U, tmp_path / "x") == "timeout"
    assert clock.t <= 5.0 + 1e-9 and socks[0].closed
    assert socks[0].timeouts and all(t <= 5.0 for t in socks[0].timeouts) and min(socks[0].timeouts) <= 1.0


def test_stalled_tls_handshake_is_bounded_by_the_deadline(tmp_path):
    clock = Clock()
    f, socks = _timed(ok_net(), clock, 5.0, handshake_s=3600.0)
    assert reason(f, U, tmp_path / "x") == "timeout"
    assert clock.t == pytest.approx(5.0) and socks[0].closed and socks[0].sent == b""  # never sent a request byte
    assert socks[0].timeouts[-1] == pytest.approx(5.0)  # min(read timeout 15 s, 5 s left)


def test_redirect_hops_share_the_original_deadline(tmp_path):
    def chain() -> Net:
        n = ok_net()
        for k in range(1, 3):
            n.routes[(HOST, f"/h{k}")] = resp(302, headers={"Location": f"/h{k + 1}"})
        n.routes[(HOST, "/h3")] = resp(302, headers={"Location": "/i/a.png?sig=Q1"})
        return n
    clock = Clock()
    f, socks = _timed(chain(), clock, 30.0, hop_s=2.0)
    assert f.fetch("https://img.example.com/h1", tmp_path / "ok")["redirects"] == 3  # control: 4 x 2 s fits in 30 s
    clock = Clock()
    n = chain()
    f, socks = _timed(n, clock, 5.0, hop_s=2.0)  # each hop 2 s (well under every per-phase timeout), total 8 s > 5 s
    assert reason(f, "https://img.example.com/h1", tmp_path / "x") == "timeout"
    assert len(n.connects) == 3 and all(s.closed for s in socks) and clock.t <= 6.0
    assert socks[1].sent and socks[2].sent == b""  # the overrunning hop is refused right after connect, before any request byte


def test_stalled_body_read_closes_socket_and_removes_partial_file(tmp_path):
    clock = Clock()
    n = ok_net(body=img(size=(300, 300)))
    f, socks = _timed(n, clock, 5.0, step=0.001)  # headers arrive, the body drips past the deadline
    assert reason(f, U, tmp_path / "x") == "timeout"
    assert socks[0].closed and not list(tmp_path.iterdir())
