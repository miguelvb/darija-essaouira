# 🌊 Wakha Essaouira — Offline-First Darija PWA

A lightweight, zero-dependency **French → Moroccan Darija** Progressive Web App built for traveling in **Essaouira, Morocco** on an **iPhone SE (2022)** with minimal mobile data usage.

Inspired by Wakha + Duolingo, it runs on a single Python 3 standard-library server and a vanilla HTML/CSS/JS PWA — **no `node_modules`, no `pip install`, no build step**.

---

## ✨ Features

### 1. 🗣️ Live Translator (2 Wakha-Style Modes)
Speak or type in **French** and get natural **Moroccan Darija** (not stiff Modern Standard Arabic) powered by **OpenRouter** (`google/gemini-3.8-flash`) + **ElevenLabs** (`eleven_flash_v2_5`, compact `32 kbps` mono MP3):
- **Mode *Pour moi* (Practice):** French-friendly syllable phonetics (e.g. *B-ch-hal ha-da ?*), literal word-for-word gloss, cultural note, and **0.75× slow playback** so you can pronounce it yourself.
- **Mode *Pour eux* (Speaker):** High-contrast large Arabic script, **1.0× natural playback**, and a **180° flip button** to show your screen across a counter.
- **iOS Voice Input:** Supports 1-tap browser speech recognition (`fr-FR`) plus **iPhone native keyboard dictation** (runs on-device with **0 KB** data).

### 2. 📖 *Sur place* — Offline Essaouira Phrasebook (43 Phrases)
Curated across 7 categories: **Politesse**, **Souk & Prix**, **Table & Port**, **Taxi & Route**, **Essaouira & Gnawa**, **Chiffres**, and **Aide**.
- Pre-generated ElevenLabs MP3s bundled in `public/audio/` (**~340 KB total** for all 43 phrases).
- Precached by the Service Worker → **0 KB mobile data** on-site.
- Instant search, 0.75× / 1× playback, and a full-screen Local display modal with 180° flip.

### 3. 🎯 *Jeu* — Offline Duolingo-Style Prep Game
Quick 5-question rounds designed for the flight, taxi, or café — **100% offline**:
- **🎧 Écoute & Comprends** (hear Darija → pick French meaning)
- **💬 Traduis en Darija** (French → pick Darija phrase)
- **🧩 Construis la phrase** (tap phonetic word tiles in order)
- Tracks **XP**, **streaks**, **hearts**, and **mastered phrases** locally in `localStorage`.

### 4. 📉 Built for Minimal Roaming Data
| Action | Mobile Data Used |
| :--- | :--- |
| Phrasebook (all 43 phrases + audio) | **0 KB** (Service Worker cache) |
| Duolingo-style game | **0 KB** (Service Worker cache) |
| Replaying any past live translation | **0 KB** (IndexedDB on phone + disk cache on server) |
| Brand-new live custom phrase | **~15–25 KB** (~1 KB JSON + 32 kbps mono MP3) |

---

## 🗂️ Project Structure

```text
darija-essaouira/
├── server.py                # Zero-dependency Python 3 static + API proxy server
├── generate_audio.py        # Batch-generates compact 32 kbps MP3s for phrases.json
├── .env.example             # Environment variables template (copy to .env)
├── tests/
│   └── test_server.py       # In-process unit & security smoke tests
└── public/
    ├── index.html           # Mobile-first PWA UI (375×667 iPhone SE layout)
    ├── style.css            # High-contrast Essaouira ocean/sand theme
    ├── app.js               # Translator, IndexedDB cache, Phrasebook & Game
    ├── phrases.json         # 43 curated Essaouira phrases (7 categories)
    ├── sw.js                # Offline Service Worker (precaches UI + all MP3s)
    ├── manifest.webmanifest # iOS/PWA manifest (scoped to ./)
    ├── icon.svg             # App icon
    └── audio/               # 43 pre-generated compact MP3 files (~340 KB)
```

---

## 🚀 Quick Start (Local)

Requires **Python 3.10+** (no third-party packages).

```bash
git clone https://github.com/miguelvb/darija-essaouira.git
cd darija-essaouira
cp .env.example .env
```

Edit `.env` with your keys and a personal PIN:
```env
OPENROUTER_API_KEY=sk-or-v1-...
OPENROUTER_MODEL=google/gemini-3.8-flash
ELEVENLABS_API_KEY=sk_...
ELEVENLABS_VOICE_ID=pNInz6obpgDQGcFmaJgB
ELEVENLABS_MODEL_ID=eleven_flash_v2_5
APP_PIN=1234
HOST=127.0.0.1
PORT=3456
```

Run the server:
```bash
python3 server.py
```
Open `http://127.0.0.1:3456` in your browser, tap **⚙️**, and enter your `APP_PIN`.

### Run Tests
```bash
python3 tests/test_server.py
```

---

## 🔊 Adding Phrases & Regenerating Offline Audio

1. Add your new phrase entry to `public/phrases.json`.
2. Run:
   ```bash
   python3 generate_audio.py
   ```
   Existing MP3s are skipped automatically (pass `--force` to regenerate all files).
3. Commit and push the new `.mp3` file in `public/audio/`.

---

## 🌐 Self-Hosted Deployment (Subpath `/darija/` Safe)

All frontend paths and the Service Worker scope are relative (`./`), so you can mount the app under a subpath like `https://yourdomain.com/darija/` without affecting your main website.

### 1. Run as a `systemd` Service
Create `/etc/systemd/system/darija.service`:
```ini
[Unit]
Description=Wakha Essaouira Darija PWA
After=network.target

[Service]
WorkingDirectory=/root/projects/darija-essaouira
Environment=HOST=127.0.0.1
Environment=PORT=3456
ExecStart=/usr/bin/python3 /root/projects/darija-essaouira/server.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```
*(If Nginx runs inside Docker, set `HOST=172.18.0.1` — your Docker bridge gateway — instead of `127.0.0.1`.)*

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now darija.service
```

### 2. Reverse Proxy

**Nginx / Nginx Proxy Manager** (e.g. `/data/nginx/custom/server_proxy.conf`):
```nginx
location = /darija {
    return 301 /darija/;
}

location /darija/ {
    proxy_pass http://127.0.0.1:3456/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

**Caddy:**
```caddy
redir /darija /darija/ 301
handle_path /darija/* {
    reverse_proxy 127.0.0.1:3456
}
```

### 3. Updating via Git
```bash
git pull && sudo systemctl restart darija.service
```

---

## 📱 Installing on iPhone (Offline Ready)

1. Open your HTTPS URL (`https://yourdomain.com/darija/`) in **Safari** while on Wi-Fi.
2. Wait until the header badge displays **✓ Prêt (43 MP3)**.
3. Tap **Share → Add to Home Screen**.
4. Open the app from your Home Screen, tap **⚙️**, and save your `APP_PIN`.
5. Switch to **Airplane Mode** to verify that **📖 Sur place** and **🎯 Jeu** play audio completely offline.
