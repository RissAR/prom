#!/usr/bin/env python3
"""Persistent async curl_cffi transport over NDJSON stdin/stdout."""

from __future__ import annotations

import asyncio
import gzip
import json
import os
import sys
import urllib.parse
from typing import Any

from curl_cffi import CurlOpt
from curl_cffi.requests import AsyncSession

REDIRECT_STATUSES = {301, 302, 303, 307, 308}
BLOCKED_HEADERS = {"connection", "host", "content-length"}
MAX_CLIENTS = int(os.environ.get("PARSER_CURL_MAX_CLIENTS", "64"))


def clean_request_headers(headers: dict[str, Any] | None) -> dict[str, str]:
    """Drop hop-by-hop/forbidden HTTP/2 headers case-insensitively."""
    if not isinstance(headers, dict):
        return {}
    cleaned: dict[str, str] = {}
    for k, v in headers.items():
        if v is None:
            continue
        key = str(k)
        if key.lower() in BLOCKED_HEADERS:
            continue
        cleaned[key] = str(v)
    return cleaned


def normalize_response_headers(headers: Any) -> dict[str, str]:
    """Convert response headers to a plain dict with lower-case keys."""
    out: dict[str, str] = {}
    if not headers:
        return out
    try:
        items = headers.items()
    except Exception:
        return out
    for k, v in items:
        lk = str(k).lower()
        if lk in out:
            out[lk] = f"{out[lk]}, {v}"
        else:
            out[lk] = str(v)
    return out


def map_curl_error(exc: Exception) -> str:
    """Map curl_cffi exceptions to tokens recognized by classify.js."""
    msg = str(exc)
    low = msg.lower()
    code = getattr(exc, "code", None)

    if code == 28 or "timed out" in low or "timeout" in low:
        return f"REQ_TIMEOUT: {msg}"
    if "407" in low or "proxy authentication" in low:
        return f"CONNECT_407: {msg}"
    if code == 5 or "proxy" in low or "couldn't resolve proxy" in low:
        return f"ERR_PROXY_CONNECTION_FAILED: {msg}"
    if code == 6 or "could not resolve host" in low or "couldn't resolve host" in low:
        return f"ENOTFOUND: {msg}"
    if code == 7 or "failed to connect" in low or "connection refused" in low:
        return f"ECONNREFUSED: {msg}"
    if code in (35, 52, 55, 56) or "reset" in low or "ssl" in low or "tls" in low or "empty reply" in low:
        return f"ECONNRESET: {msg}"
    return f"ECONNRESET: {msg}"


class TransportServer:
    """Async NDJSON transport maintaining pooled AsyncSession instances."""

    def __init__(self) -> None:
        self.sessions: dict[tuple[str, str, str, str], AsyncSession] = {}
        self.write_lock = asyncio.Lock()
        self.tasks: set[asyncio.Task[None]] = set()
        self.shutdown_event = asyncio.Event()

    async def write_json(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        async with self.write_lock:
            sys.stdout.write(line)
            sys.stdout.flush()

    def get_session(
        self,
        session_key: str,
        proxy: str | None,
        local_address: str | None,
        impersonate: str,
        rotating: bool = False,
    ) -> AsyncSession:
        key = (
            session_key or "default",
            proxy or "",
            local_address or "",
            impersonate or "chrome131",
            bool(rotating),
        )
        sess = self.sessions.get(key)
        if sess is None:
            opts: dict[str, Any] = {
                "impersonate": impersonate or "chrome131",
                "max_clients": MAX_CLIENTS,
            }
            if local_address:
                opts["interface"] = local_address
            if rotating:
                opts["discard_cookies"] = True
                opts["curl_options"] = {
                    CurlOpt.FRESH_CONNECT: 1,
                    CurlOpt.FORBID_REUSE: 1,
                }
            sess = AsyncSession(**opts)
            self.sessions[key] = sess
        return sess

    async def reset_session(self, session_key: str) -> None:
        target = session_key or "default"
        keys = [k for k in self.sessions if k[0] == target]
        for k in keys:
            sess = self.sessions.pop(k)
            try:
                await sess.close()
            except Exception:
                pass

    async def handle_fetch(self, req: dict[str, Any]) -> None:
        req_id = req.get("id")
        try:
            url = str(req["url"])
            proxy = req.get("proxy") or None
            session_key = str(req.get("sessionKey") or "default")
            local_address = req.get("localAddress") or None
            timeout_ms = int(req.get("timeoutMs") or 30000)
            timeout_sec = max(0.1, timeout_ms / 1000.0)
            max_redirects = int(req.get("maxRedirects") if req.get("maxRedirects") is not None else 3)
            headers = clean_request_headers(req.get("headers"))
            stop_on_restriction = bool(req.get("stopOnRestriction", False))
            impersonate = str(req.get("impersonate") or "chrome131")
            rotating = bool(req.get("rotating", False))

            session = self.get_session(session_key, proxy, local_address, impersonate, rotating)

            current_url = url
            total_bytes = 0
            hops = 0

            while True:
                kwargs: dict[str, Any] = {
                    "headers": headers,
                    "timeout": timeout_sec,
                    "allow_redirects": False,
                }
                if proxy:
                    kwargs["proxy"] = proxy

                resp = await session.get(current_url, **kwargs)

                wire_bytes = 0
                try:
                    cl = resp.headers.get("content-length")
                    if cl and str(cl).isdigit() and int(cl) > 0:
                        wire_bytes = int(cl)
                except Exception:
                    wire_bytes = 0
                if wire_bytes <= 0:
                    raw_content = resp.content or b""
                    enc = str(resp.headers.get("content-encoding") or "").lower()
                    if raw_content and any(e in enc for e in ("gzip", "deflate", "br")):
                        wire_bytes = len(gzip.compress(raw_content, compresslevel=6))
                    else:
                        wire_bytes = len(raw_content)
                total_bytes += wire_bytes

                resp_headers = normalize_response_headers(resp.headers)
                status = int(resp.status_code)

                if stop_on_restriction and (
                    status in (403, 429) or resp_headers.get("cf-mitigated", "").lower() == "challenge"
                ):
                    await self.write_json({
                        "id": req_id,
                        "ok": True,
                        "status": status,
                        "headers": resp_headers,
                        "body": "",
                        "bytes": 0,
                        "finalUrl": current_url,
                    })
                    return

                location = resp_headers.get("location")
                if status in REDIRECT_STATUSES and location:
                    next_url = urllib.parse.urljoin(current_url, location)
                    if hops < max_redirects:
                        hops += 1
                        current_url = next_url
                        continue
                    await self.write_json({
                        "id": req_id,
                        "ok": True,
                        "status": status,
                        "headers": resp_headers,
                        "body": resp.text,
                        "bytes": total_bytes,
                        "finalUrl": next_url,
                    })
                    return

                await self.write_json({
                    "id": req_id,
                    "ok": True,
                    "status": status,
                    "headers": resp_headers,
                    "body": resp.text,
                    "bytes": total_bytes,
                    "finalUrl": current_url,
                })
                return

        except Exception as exc:
            await self.write_json({
                "id": req_id,
                "ok": False,
                "error": map_curl_error(exc),
            })

    async def process_line(self, raw_line: str) -> None:
        line = raw_line.strip()
        if not line:
            return
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            await self.write_json({"id": None, "ok": False, "error": f"INVALID_JSON: {exc}"})
            return

        cmd = req.get("cmd")
        if cmd == "shutdown":
            self.shutdown_event.set()
            return
        if cmd == "reset_session":
            await self.reset_session(str(req.get("sessionKey") or "default"))
            if req.get("id") is not None:
                await self.write_json({"id": req.get("id"), "ok": True})
            return

        task = asyncio.create_task(self.handle_fetch(req))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def close_all(self) -> None:
        if self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)
        for sess in list(self.sessions.values()):
            try:
                await sess.close()
            except Exception:
                pass
        self.sessions.clear()

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        try:
            while not self.shutdown_event.is_set():
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if not line:
                    break
                await self.process_line(line)
        finally:
            await self.close_all()


def main() -> int:
    server = TransportServer()
    try:
        asyncio.run(server.run())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
