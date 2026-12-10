#!/usr/bin/env python3
"""
Darija Essaouira — Zero-dependency Python 3 server.
Serves the offline-first PWA from ./public and proxies OpenRouter + ElevenLabs
with server-side disk caching and optional PIN protection.
"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
CACHE_DIR = BASE_DIR / "cache"
TRANS_CACHE_DIR = CACHE_DIR / "translations"
TTS_CACHE_DIR = CACHE_DIR / "tts"

# Ensure extra PWA MIME types are registered on Windows & Linux
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("audio/mpeg", ".mp3")
mimetypes.add_type("image/svg+xml", ".svg")


def load_dotenv(path: Path) -> None:
    """Load key=value pairs from .env without overriding existing env vars."""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv(BASE_DIR / ".env")
load_dotenv(BASE_DIR / ".env.local")

TRANSLATE_SYSTEM_PROMPT = """Tu es un expert en Darija marocain naturel parlé au quotidien à Essaouira (Maroc).
L'utilisateur te donne une phrase ou une question en français (parfois dictée à la voix).
Traduis-la en Darija marocain naturel, poli et courant (pas d'arabe littéraire/MSA sauf formules religieuses/politesse courantes comme Salam alikoum, Inshallah, Hamdullah).

Réponds UNIQUEMENT avec un objet JSON valide (sans markdown, sans texte autour) contenant exactement ces 5 clés :
{
  "darija_arabic": "La phrase en écriture arabe avec voyelles/harakat marocaines simples pour guider une synthèse vocale naturelle en Darija",
  "darija_latin": "Transcription latine/arabizi naturelle (ex: Bsh7al hada ?)",
  "phonetic_fr": "Prononciation phonétique lisible par un francophone avec tirets entre syllabes (ex: B-ch-hal ha-da ?)",
  "literal_fr": "Traduction mot à mot très courte pour aider à mémoriser",
  "note_fr": "Courte astuce culturelle ou variante polie (max 12 mots, ou chaîne vide)"
}
"""


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]


def extract_json_object(raw: str) -> dict:
    """Parse strict JSON or recover JSON block if the model wrapped it in fences."""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if not match:
            raise
        return json.loads(match.group(0))


def call_openrouter(french_text: str) -> dict:
    api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not api_key or api_key.startswith("sk-or-v1-your-"):
        raise RuntimeError("OPENROUTER_API_KEY is not configured on the server.")

    model = os.environ.get("OPENROUTER_MODEL", "google/gemini-3.8-flash").strip()
    payload = {
        "model": model,
        "temperature": 0.1,
        "max_tokens": 240,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": TRANSLATE_SYSTEM_PROMPT},
            {"role": "user", "content": french_text},
        ],
    }

    req = urllib.request.Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://arkinos.net",
            "X-Title": "Darija Essaouira",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"OpenRouter HTTP {exc.code}: {detail}") from exc

    content = data["choices"][0]["message"]["content"]
    parsed = extract_json_object(content)
    return {
        "french": french_text,
        "darija_arabic": str(parsed.get("darija_arabic", "")).strip(),
        "darija_latin": str(parsed.get("darija_latin", "")).strip(),
        "phonetic_fr": str(parsed.get("phonetic_fr", "")).strip(),
        "literal_fr": str(parsed.get("literal_fr", "")).strip(),
        "note_fr": str(parsed.get("note_fr", "")).strip(),
    }


LISTEN_SYSTEM_PROMPT = """Tu es un interprète expert en Darija marocain (y compris mêlé de français, comme parlé à Essaouira).
Écoute attentivement l'enregistrement audio d'un Marocain qui parle en Darija (ou franco-darija).
Réponds UNIQUEMENT avec un objet JSON valide (sans markdown, sans texte autour) contenant exactement ces 4 clés :
{
  "french": "Traduction française claire, naturelle et fidèle de ce qui vient d'être dit",
  "darija_latin": "Transcription en Darija latin/arabizi de ce que tu as entendu",
  "darija_arabic": "Transcription courte en écriture arabe",
  "note_fr": "Courte précision utile sur le prix/contexte/politesse (max 14 mots, ou chaîne vide)"
}
Si l'audio est silencieux ou incompréhensible, mets "french": "Je n'ai pas bien entendu, peux-tu répéter ?" et laisse les autres champs vides.
"""


def call_openrouter_listen(audio_b64: str, audio_format: str) -> dict:
    api_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if not api_key or api_key.startswith("sk-or-v1-your-"):
        raise RuntimeError("OPENROUTER_API_KEY is not configured on the server.")

    model = os.environ.get("OPENROUTER_MODEL", "google/gemini-3.8-flash").strip()
    fmt = audio_format.lower().strip()
    if fmt not in ("mp3", "wav", "m4a", "mp4", "webm", "ogg", "aac", "flac"):
        fmt = "mp4"

    def _send_listen_request(fmt_to_try: str) -> dict:
        payload = {
            "model": model,
            "temperature": 0.1,
            "max_tokens": 240,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": LISTEN_SYSTEM_PROMPT},
                        {
                            "type": "input_audio",
                            "input_audio": {"data": audio_b64, "format": fmt_to_try},
                        },
                    ],
                }
            ],
        }
        req = urllib.request.Request(
            "https://openrouter.ai/api/v1/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "HTTP-Referer": "https://arkinos.net",
                "X-Title": "Darija Essaouira",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))

    try:
        data = _send_listen_request(fmt)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        # iOS Safari records audio/mp4 (AAC); retry as m4a if provider rejects mp4
        if fmt == "mp4" and exc.code == 400:
            try:
                data = _send_listen_request("m4a")
            except urllib.error.HTTPError as exc2:
                detail2 = exc2.read().decode("utf-8", errors="replace")[:300]
                raise RuntimeError(f"OpenRouter HTTP {exc2.code}: {detail2}") from exc2
        else:
            raise RuntimeError(f"OpenRouter HTTP {exc.code}: {detail}") from exc

    content = data["choices"][0]["message"]["content"]
    parsed = extract_json_object(content)
    return {
        "french": str(parsed.get("french", "")).strip(),
        "darija_latin": str(parsed.get("darija_latin", "")).strip(),
        "darija_arabic": str(parsed.get("darija_arabic", "")).strip(),
        "note_fr": str(parsed.get("note_fr", "")).strip(),
    }


def call_elevenlabs(darija_arabic: str) -> bytes:
    api_key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    if not api_key or api_key.startswith("sk_your-"):
        raise RuntimeError("ELEVENLABS_API_KEY is not configured on the server.")

    voice_id = os.environ.get("ELEVENLABS_VOICE_ID", "pNCAEmZFNur1TpjR9TC0").strip()
    model_id = os.environ.get("ELEVENLABS_MODEL_ID", "eleven_flash_v2_5").strip()

    # 32 kbps mono MP3 + low-latency optimization: crisp & fast on mobile data
    url = (
        f"https://api.elevenlabs.io/v1/text-to-speech/{urllib.parse.quote(voice_id)}"
        "?output_format=mp3_22050_32&optimize_streaming_latency=3"
    )
    payload = {
        "text": darija_arabic,
        "model_id": model_id,
        "voice_settings": {
            "stability": 0.55,
            "similarity_boost": 0.75,
            "style": 0.15,
            "use_speaker_boost": True,
        },
    }

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "xi-api-key": api_key,
            "Content-Type": "application/json",
            "Accept": "audio/mpeg",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"ElevenLabs HTTP {exc.code}: {detail}") from exc


class DarijaHandler(BaseHTTPRequestHandler):
    server_version = "DarijaEssaouira/1.0"

    def log_message(self, fmt: str, *args) -> None:
        if os.environ.get("QUIET_LOGS") == "1":
            return
        super().log_message(fmt, *args)

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        cache_control: str = "public, max-age=3600",
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache_control)
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self, max_bytes: int = 32_768) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0 or length > max_bytes:
            raise ValueError("Invalid or oversized request body.")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _check_pin(self) -> bool:
        expected = os.environ.get("APP_PIN", "").strip()
        if not expected:
            return True
        provided = (self.headers.get("X-App-Pin") or "").strip()
        return provided == expected

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/health" or path.endswith("/api/health"):
            audio_dir = PUBLIC_DIR / "audio"
            bundled_audio = (
                len(list(audio_dir.glob("*.mp3"))) if audio_dir.is_dir() else 0
            )
            openrouter_key = os.environ.get("OPENROUTER_API_KEY", "").strip()
            eleven_key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "hasOpenRouter": bool(
                        openrouter_key and not openrouter_key.startswith("sk-or-v1-your-")
                    ),
                    "hasElevenLabs": bool(
                        eleven_key and not eleven_key.startswith("sk_your-")
                    ),
                    "pinRequired": bool(os.environ.get("APP_PIN", "").strip()),
                    "bundledAudioCount": bundled_audio,
                },
            )
            return

        # Serve static files from ./public
        rel = urllib.parse.unquote(path.lstrip("/"))
        if not rel or rel.endswith("/"):
            rel = "index.html"
        target = (PUBLIC_DIR / rel).resolve()

        # Prevent directory traversal outside PUBLIC_DIR
        try:
            target.relative_to(PUBLIC_DIR.resolve())
        except ValueError:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden"})
            return

        if not target.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        content_type, _ = mimetypes.guess_type(str(target))
        if not content_type:
            content_type = "application/octet-stream"
        if content_type.startswith("text/") or content_type == "application/javascript":
            content_type += "; charset=utf-8"

        # Pre-generated MP3s & icons can be cached aggressively; app shell stays fresh
        if target.suffix in (".mp3", ".svg"):
            cache_ctrl = "public, max-age=2592000, immutable"
        else:
            cache_ctrl = "no-cache"

        self._send_bytes(HTTPStatus.OK, target.read_bytes(), content_type, cache_ctrl)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        is_translate = path == "/api/translate" or path.endswith("/api/translate")
        is_tts = path == "/api/tts" or path.endswith("/api/tts")
        is_listen = path == "/api/listen" or path.endswith("/api/listen")

        if not (is_translate or is_tts or is_listen):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint"})
            return

        if not self._check_pin():
            self._send_json(
                HTTPStatus.UNAUTHORIZED,
                {"error": "PIN requis ou incorrect.", "code": "INVALID_PIN"},
            )
            return

        try:
            body = self._read_json_body(max_bytes=2_500_000 if is_listen else 32_768)
        except Exception:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return

        if is_listen:
            audio_b64 = str(body.get("audio_base64", "")).strip()
            audio_fmt = str(body.get("format", "mp4")).strip()
            if not audio_b64:
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "Audio manquant."}
                )
                return
            try:
                result = call_openrouter_listen(audio_b64, audio_fmt)
            except Exception as exc:
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.OK, result)
            return

        if path.endswith("/api/translate"):
            text = str(body.get("text", "")).strip()
            if not text:
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "Le texte français est vide."}
                )
                return
            if len(text) > 400:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Phrase trop longue (max 400 caractères)."},
                )
                return

            TRANS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            cache_key = sha256_hex(text.lower())
            cache_file = TRANS_CACHE_DIR / f"{cache_key}.json"
            if cache_file.is_file():
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                cached["cached"] = True
                self._send_json(HTTPStatus.OK, cached)
                return

            try:
                result = call_openrouter(text)
            except Exception as exc:
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
                return

            cache_file.write_text(
                json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            result["cached"] = False
            self._send_json(HTTPStatus.OK, result)
            return

        if path.endswith("/api/tts"):
            text = str(body.get("text", "")).strip()
            if not text:
                self._send_json(
                    HTTPStatus.BAD_REQUEST, {"error": "Texte Darija manquant."}
                )
                return
            if len(text) > 500:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Texte trop long pour l'audio (max 500 caractères)."},
                )
                return

            TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            voice_id = os.environ.get("ELEVENLABS_VOICE_ID", "pNCAEmZFNur1TpjR9TC0")
            model_id = os.environ.get("ELEVENLABS_MODEL_ID", "eleven_flash_v2_5")
            cache_key = sha256_hex(f"{voice_id}|{model_id}|{text}")
            cache_file = TTS_CACHE_DIR / f"{cache_key}.mp3"

            if cache_file.is_file():
                self._send_bytes(
                    HTTPStatus.OK,
                    cache_file.read_bytes(),
                    "audio/mpeg",
                    "public, max-age=2592000",
                )
                return

            try:
                audio_bytes = call_elevenlabs(text)
            except Exception as exc:
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
                return

            cache_file.write_bytes(audio_bytes)
            self._send_bytes(
                HTTPStatus.OK,
                audio_bytes,
                "audio/mpeg",
                "public, max-age=2592000",
            )


def run_server(host: str | None = None, port: int | None = None) -> None:
    bind_host = host or os.environ.get("HOST", "127.0.0.1")
    bind_port = port if port is not None else int(os.environ.get("PORT", "3456"))
    httpd = ThreadingHTTPServer((bind_host, bind_port), DarijaHandler)
    print(f"Darija Essaouira running on http://{bind_host}:{bind_port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    run_server()
