#!/usr/bin/env python3
"""
Batch-generate compact offline MP3 files (32 kbps mono) for all phrases in
public/phrases.json using your ElevenLabs API key in .env.

- Skips phrases whose MP3 already exists (safe to re-run, 0 wasted credits).
- Pass --force to regenerate all files.
- Audits every generated file and prints total offline bundle size.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PHRASES_PATH = BASE_DIR / "public" / "phrases.json"
AUDIO_DIR = BASE_DIR / "public" / "audio"


def load_dotenv(path: Path) -> None:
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


def generate_mp3(text: str, api_key: str, voice_id: str, model_id: str) -> bytes:
    url = (
        f"https://api.elevenlabs.io/v1/text-to-speech/{urllib.parse.quote(voice_id)}"
        "?output_format=mp3_22050_32"
    )
    payload = {
        "text": text,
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
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def main() -> None:
    load_dotenv(BASE_DIR / ".env")
    load_dotenv(BASE_DIR / ".env.local")

    force = "--force" in sys.argv
    api_key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    if not api_key or api_key.startswith("sk_your-"):
        print("ERROR: Set ELEVENLABS_API_KEY in .env before running generate_audio.py")
        sys.exit(1)

    voice_id = os.environ.get("ELEVENLABS_VOICE_ID", "pNCAEmZFNur1TpjR9TC0").strip()
    model_id = os.environ.get("ELEVENLABS_MODEL_ID", "eleven_flash_v2_5").strip()

    data = json.loads(PHRASES_PATH.read_text(encoding="utf-8"))
    phrases = data["phrases"]
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)

    generated = 0
    skipped = 0
    total_chars = 0

    for idx, phrase in enumerate(phrases, start=1):
        pid = phrase["id"]
        out_file = AUDIO_DIR / f"{pid}.mp3"
        if out_file.is_file() and out_file.stat().st_size > 1000 and not force:
            skipped += 1
            continue

        arabic = phrase["darija_arabic"]
        total_chars += len(arabic)
        print(f"[{idx}/{len(phrases)}] Generating {pid}.mp3 ({len(arabic)} chars)...")
        try:
            mp3 = generate_mp3(arabic, api_key, voice_id, model_id)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:250]
            print(f"  FAILED HTTP {exc.code}: {detail}")
            sys.exit(1)

        if len(mp3) < 1000:
            print(f"  WARNING: {pid}.mp3 is unexpectedly small ({len(mp3)} bytes)")
        out_file.write_bytes(mp3)
        generated += 1
        time.sleep(0.25)

    # Audit bundle
    mp3_files = sorted(AUDIO_DIR.glob("*.mp3"))
    total_bytes = sum(f.stat().st_size for f in mp3_files)
    missing = [p["id"] for p in phrases if not (AUDIO_DIR / f"{p['id']}.mp3").is_file()]

    print("\n--- Audio Pack Audit ---")
    print(f"Generated now : {generated} ({total_chars} chars)")
    print(f"Already cached: {skipped}")
    print(f"Total MP3s    : {len(mp3_files)} / {len(phrases)}")
    print(f"Total size    : {total_bytes / (1024 * 1024):.2f} MB ({total_bytes // 1024} KB)")
    if missing:
        print(f"MISSING       : {', '.join(missing)}")
        sys.exit(1)
    print("STATUS        : OK (all phrases ready for offline PWA caching!)")


if __name__ == "__main__":
    main()
