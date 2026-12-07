# Wakha Essaouira — Offline-First Darija PWA

Lightweight, zero-dependency Python 3 + Vanilla JS Progressive Web App built for **iPhone SE 2022** with minimal mobile data usage in Essaouira.

## Features
- **🗣️ Live Translator (2 Wakha-style modes)**:
  - **Pour moi**: French-friendly syllable phonetics, literal gloss, 0.75× slow audio playback.
  - **Pour eux**: High-contrast large Arabic script, 1.0× natural playback, 180° screen flip.
  - **0 KB repeat calls**: IndexedDB caches every live translation + MP3 locally on the phone, plus disk caching on the server.
- **📖 Sur place (Offline Phrasebook)**: 42 curated Essaouira phrases (Politesse, Souk & Prix, Table & Port, Taxi, Essaouira/Gnawa, Chiffres, Aide) with pre-generated compact `32 kbps` MP3 audio.
- **🎯 Jeu (Offline Duolingo-style prep)**: 5-question rounds (Listening quiz, FR → Darija, Word-Tile Builder) with XP, streaks, and hearts stored locally.

## 1. Local Setup
```bash
cp .env.example .env
# Edit .env and paste OPENROUTER_API_KEY, ELEVENLABS_API_KEY, and choose APP_PIN
python server.py
```
Open `http://127.0.0.1:3456`.

## 2. Pre-Generate Offline Audio Pack (Run Once Before Traveling)
```bash
python generate_audio.py
```
This generates compact `32 kbps` MP3s in `public/audio/` (~1–1.5 MB total) so the Phrasebook and Duolingo Game use **0 KB mobile data** in Morocco. Commit `public/audio/` to Git so your server serves them immediately.

## 3. Deploy via Git to `arkinos.net`
```bash
git clone https://github.com/miguelvb/darija-essaouira.git
cd darija-essaouira
cp .env.example .env && nano .env
python3 server.py
```

### Example Nginx Reverse Proxy (subpath `https://arkinos.net/darija/`)
```nginx
location /darija/ {
    proxy_pass http://127.0.0.1:3456/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

### Example `systemd` Service (`/etc/systemd/system/darija.service`)
```ini
[Unit]
Description=Wakha Essaouira Darija PWA
After=network.target

[Service]
WorkingDirectory=/path/to/darija-essaouira
ExecStart=/usr/bin/python3 /path/to/darija-essaouira/server.py
Restart=always

[Install]
WantedBy=multi-user.target
```

## 4. Install on iPhone SE 2022
1. Open `https://arkinos.net/darija/` in **Safari** (on Wi-Fi before leaving).
2. Wait until the top badge shows **✓ Prêt (42 MP3)**.
3. Tap **Share → Add to Home Screen**.
4. Open settings (⚙️) and save your 4-digit **PIN**.
5. Test in **Airplane Mode**!
