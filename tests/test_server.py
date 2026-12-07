#!/usr/bin/env python3
"""In-process unit & smoke tests for server.py (runs anywhere, no network required)."""

from __future__ import annotations

import io
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

os.environ["APP_PIN"] = "4321"
os.environ["QUIET_LOGS"] = "1"

import server  # noqa: E402


class FakeSocket:
    def __init__(self, raw_request: bytes):
        self._rfile = io.BytesIO(raw_request)
        self._wfile = io.BytesIO()

    def makefile(self, mode: str, *args, **kwargs):
        return self._rfile if "r" in mode else self._wfile

    def sendall(self, data: bytes):
        self._wfile.write(data)

    def close(self):
        pass


def invoke(method: str, path: str, body: dict | None = None, headers: dict | None = None):
    payload = json.dumps(body).encode("utf-8") if body is not None else b""
    hdrs = {"Host": "localhost"}
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(payload))
    if headers:
        hdrs.update(headers)
    head = f"{method} {path} HTTP/1.1\r\n" + "".join(
        f"{k}: {v}\r\n" for k, v in hdrs.items()
    ) + "\r\n"
    sock = FakeSocket(head.encode("utf-8") + payload)
    server.DarijaHandler(sock, ("127.0.0.1", 55555), None)
    raw_resp = sock._wfile.getvalue()
    header_bytes, _, body_bytes = raw_resp.partition(b"\r\n\r\n")
    status_line = header_bytes.splitlines()[0].decode("ascii")
    status = int(status_line.split(" ")[1])
    return status, body_bytes


def main() -> None:
    # 1. Health endpoint
    status, raw = invoke("GET", "/api/health")
    assert status == 200, f"Expected 200, got {status}"
    health = json.loads(raw)
    assert health["ok"] is True
    assert health["pinRequired"] is True
    print("[PASS] GET /api/health")

    # 2. Subpath health endpoint (works behind /darija reverse proxy too)
    status, raw = invoke("GET", "/darija/api/health")
    assert status == 200, f"Expected 200, got {status}"
    print("[PASS] GET /darija/api/health")

    # 3. PIN rejection
    status, _ = invoke("POST", "/api/translate", {"text": "Bonjour"})
    assert status == 401, f"Expected 401 without PIN, got {status}"
    print("[PASS] POST /api/translate rejects missing PIN (401)")

    # 4. Wrong PIN rejection
    status, _ = invoke(
        "POST", "/api/translate", {"text": "Bonjour"}, headers={"X-App-Pin": "0000"}
    )
    assert status == 401, f"Expected 401 with wrong PIN, got {status}"
    print("[PASS] POST /api/translate rejects wrong PIN (401)")

    # 5. Empty input validation with right PIN
    status, _ = invoke(
        "POST", "/api/translate", {"text": "   "}, headers={"X-App-Pin": "4321"}
    )
    assert status == 400, f"Expected 400 for empty text, got {status}"
    print("[PASS] POST /api/translate validates empty input (400)")

    # 6. TTS empty input validation
    status, _ = invoke(
        "POST", "/api/tts", {"text": ""}, headers={"X-App-Pin": "4321"}
    )
    assert status == 400, f"Expected 400 for empty TTS text, got {status}"
    print("[PASS] POST /api/tts validates empty input (400)")

    # 6b. Listen endpoint PIN & empty validation
    status, _ = invoke("POST", "/api/listen", {"audio_base64": "AAAA"})
    assert status == 401, f"Expected 401 without PIN on /api/listen, got {status}"
    status, _ = invoke(
        "POST", "/api/listen", {"audio_base64": ""}, headers={"X-App-Pin": "4321"}
    )
    assert status == 400, f"Expected 400 for empty audio on /api/listen, got {status}"
    print("[PASS] POST /api/listen enforces PIN (401) and validates empty audio (400)")

    # 7. Path traversal blocked
    status, _ = invoke("GET", "/../server.py")
    assert status in (403, 404), f"Expected 403/404 for traversal, got {status}"
    print("[PASS] Path traversal blocked")

    # 8. JSON extraction helper
    parsed = server.extract_json_object('```json\n{"darija_latin": "Wakha"}\n```')
    assert parsed["darija_latin"] == "Wakha"
    print("[PASS] extract_json_object handles fenced JSON")

    print("ALL SERVER SMOKE TESTS PASSED")


if __name__ == "__main__":
    main()
