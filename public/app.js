/* Wakha Essaouira — Offline-first Darija PWA (iPhone SE 2022 optimized) */
(() => {
  "use strict";

  const DB_NAME = "darija_essaouira_db";
  const DB_VERSION = 1;
  const STORE_TRANS = "translations";
  const STORE_AUDIO = "audio";

  const LS_PIN = "darija_pin";
  const LS_HISTORY = "darija_history_v1";
  const LS_GAME = "darija_game_stats_v1";
  const LS_THEME = "darija_theme_v1";

  let mediaRecorder = null;
  let recordedChunks = [];
  let isRecordingDarija = false;
  let recordTimer = null;
  let recordSeconds = 0;
  let activeStream = null;

  let phrasesData = { categories: [], phrases: [] };
  let activeCat = "all";
  let mode = "me"; // "me" (0.75x + phonetic) | "local" (1.0x + large Arabic)
  let playbackRate = 0.75;
  let currentResult = null;
  let currentModalPhrase = null;
  let audioEl = new Audio();
  let activeObjectUrl = null;
  let recognition = null;
  let isListening = false;

  // Game state
  let gameState = {
    questions: [],
    index: 0,
    hearts: 3,
    correctCount: 0,
    answered: false,
    builderSelected: []
  };

  // --- DOM refs ---
  const $ = (id) => document.getElementById(id);

  // --- IndexedDB wrapper (0 KB replay for live translations & audio) ---
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_TRANS)) db.createObjectStore(STORE_TRANS);
        if (!db.objectStoreNames.contains(STORE_AUDIO)) db.createObjectStore(STORE_AUDIO);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(store, key) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  }

  async function idbPut(store, key, val) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore quota/private-mode errors gracefully
    }
  }

  // --- Helpers ---
  function getPin() {
    return localStorage.getItem(LS_PIN) || "";
  }

  function apiHeaders() {
    const h = { "Content-Type": "application/json" };
    const pin = getPin();
    if (pin) h["X-App-Pin"] = pin;
    return h;
  }

  function showError(msg) {
    const el = $("translateError");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function playBlob(blob, rate = 1.0) {
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = URL.createObjectURL(blob);
    audioEl.pause();
    audioEl.src = activeObjectUrl;
    audioEl.playbackRate = rate;
    return audioEl.play();
  }

  function playUrl(url, rate = 1.0) {
    audioEl.pause();
    audioEl.src = url;
    audioEl.playbackRate = rate;
    return audioEl.play();
  }

  function speakFallback(text, rate = 0.9) {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ar-MA";
    u.rate = rate;
    window.speechSynthesis.speak(u);
  }

  async function playDarijaAudio({ phraseId = null, arabicText = "", rate = 1.0 }) {
    // 1. Try pre-generated offline phrasebook MP3 first (0 KB)
    if (phraseId) {
      try {
        const resp = await fetch(`./audio/${phraseId}.mp3`);
        if (resp.ok && (resp.headers.get("content-type") || "").includes("audio")) {
          const blob = await resp.blob();
          if (blob.size > 500) {
            await playBlob(blob, rate);
            return "bundled";
          }
        }
      } catch {
        // Not bundled yet, continue to cache / live API
      }
    }

    // 2. Try IndexedDB cached MP3 (0 KB)
    const cacheKey = arabicText.trim();
    if (cacheKey) {
      const cachedBlob = await idbGet(STORE_AUDIO, cacheKey);
      if (cachedBlob) {
        await playBlob(cachedBlob, rate);
        return "idb";
      }
    }

    // 3. Call live /api/tts if online
    if (navigator.onLine && cacheKey) {
      const resp = await fetch("./api/tts", {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({ text: cacheKey })
      });
      if (resp.status === 401) {
        openSettings();
        throw new Error("Entre ton code PIN dans les paramètres (⚙️).");
      }
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || "Erreur audio ElevenLabs.");
      }
      const blob = await resp.blob();
      await idbPut(STORE_AUDIO, cacheKey, blob);
      await playBlob(blob, rate);
      return "live";
    }

    // 4. Last-resort offline device speech synthesis
    speakFallback(arabicText, rate);
    return "fallback";
  }

  // --- Tabs ---
  function initTabs() {
    document.querySelectorAll(".tab-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.tab;
        document.querySelectorAll(".tab-item").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
      });
    });
  }

  // --- Mode Switch (Wakha 2 modes) ---
  function setMode(nextMode) {
    mode = nextMode;
    playbackRate = mode === "me" ? 0.75 : 1.0;
    $("modeMeBtn").classList.toggle("active", mode === "me");
    $("modeMeBtn").setAttribute("aria-selected", String(mode === "me"));
    $("modeLocalBtn").classList.toggle("active", mode === "local");
    $("modeLocalBtn").setAttribute("aria-selected", String(mode === "local"));

    const card = $("resultCard");
    card.classList.toggle("local-mode", mode === "local");
    $("speedBtn").textContent = `${playbackRate}×`;
    $("playBtnText").textContent = mode === "me" ? "Écouter lentement (0.75×)" : "Faire écouter (1×)";
  }

  // --- Live Translator ---
  function renderResult(item, sourceTag = "En ligne") {
    currentResult = item;
    $("resultCard").classList.remove("hidden", "flipped");
    $("resultCacheTag").textContent = sourceTag;
    $("resPhonetic").textContent = item.phonetic_fr || item.darija_latin || "";
    $("resArabic").textContent = item.darija_arabic || "";
    $("resLatin").textContent = item.darija_latin ? `Arabizi : ${item.darija_latin}` : "";
    $("resLiteral").textContent = item.literal_fr ? `Mot à mot : « ${item.literal_fr} »` : "";
    $("resNote").textContent = item.note_fr || "";
    $("resFrenchEcho").textContent = `FR : ${item.french}`;
    setMode(mode);
  }

  function loadHistory() {
    try {
      return JSON.parse(localStorage.getItem(LS_HISTORY) || "[]");
    } catch {
      return [];
    }
  }

  function saveToHistory(item) {
    const list = loadHistory().filter((x) => x.french.toLowerCase() !== item.french.toLowerCase());
    list.unshift(item);
    localStorage.setItem(LS_HISTORY, JSON.stringify(list.slice(0, 20)));
    renderHistory();
  }

  function renderHistory() {
    const list = loadHistory();
    const sec = $("historySection");
    const el = $("historyList");
    if (!list.length) {
      sec.classList.add("hidden");
      return;
    }
    sec.classList.remove("hidden");
    el.innerHTML = "";
    list.forEach((item) => {
      const row = document.createElement("div");
      row.className = "history-item";
      row.innerHTML = `
        <div>
          <div class="history-item-fr"></div>
          <div class="history-item-da"></div>
        </div>
        <span>▶️</span>
      `;
      row.querySelector(".history-item-fr").textContent = item.french;
      row.querySelector(".history-item-da").textContent = item.phonetic_fr || item.darija_latin;
      row.addEventListener("click", () => {
        $("frenchInput").value = item.french;
        renderResult(item, "⚡ Cache local (0 Ko)");
        playCurrentResult();
      });
      el.appendChild(row);
    });
  }

  async function translateFrench() {
    const text = $("frenchInput").value.trim();
    if (!text) return;
    showError("");

    const key = text.toLowerCase();

    // 1. Check built-in offline phrasebook first (0 KB!)
    const builtIn = phrasesData.phrases.find((p) => p.french.toLowerCase() === key);
    if (builtIn) {
      renderResult(builtIn, "📖 Guide hors-ligne (0 Ko)");
      saveToHistory(builtIn);
      return;
    }

    // 2. Check IndexedDB cache (0 KB!)
    const cached = await idbGet(STORE_TRANS, key);
    if (cached) {
      renderResult(cached, "⚡ Cache local (0 Ko)");
      saveToHistory(cached);
      return;
    }

    if (!navigator.onLine) {
      showError("Tu es hors-ligne : cette phrase n'est pas encore en cache. Utilise l'onglet 'Sur place'.");
      return;
    }

    const btn = $("translateBtn");
    btn.disabled = true;
    btn.textContent = "Traduction...";

    try {
      const resp = await fetch("./api/translate", {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({ text })
      });
      if (resp.status === 401) {
        openSettings();
        throw new Error("Code PIN requis ou incorrect (clique ⚙️).");
      }
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "Erreur de traduction.");

      await idbPut(STORE_TRANS, key, data);
      renderResult(data, data.cached ? "☁️ Cache serveur" : "🌐 En ligne");
      saveToHistory(data);
    } catch (err) {
      showError(err.message || "Erreur réseau.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Traduire →";
    }
  }

  async function playCurrentResult() {
    if (!currentResult) return;
    const btn = $("playResultBtn");
    const label = $("playBtnText");
    const prev = label.textContent;
    btn.disabled = true;
    label.textContent = "Chargement audio...";
    showError("");

    try {
      await playDarijaAudio({
        phraseId: currentResult.id || null,
        arabicText: currentResult.darija_arabic || "",
        rate: playbackRate
      });
    } catch (err) {
      showError(err.message || "Audio indisponible.");
    } finally {
      btn.disabled = false;
      label.textContent = prev;
    }
  }

  function initVoiceInput() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const micBtn = $("micBtn");
    if (!SpeechRec) {
      micBtn.title = "Utilise le micro du clavier iPhone";
      micBtn.addEventListener("click", () => {
        $("frenchInput").focus();
        showError("Astuce iPhone : appuie sur le micro 🎙️ en bas du clavier iOS (fonctionne hors-ligne).");
      });
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = "fr-FR";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isListening = true;
      micBtn.classList.add("listening");
      $("micLabel").textContent = "Écoute...";
    };
    recognition.onend = () => {
      isListening = false;
      micBtn.classList.remove("listening");
      $("micLabel").textContent = "Parler";
    };
    recognition.onerror = () => {
      isListening = false;
      micBtn.classList.remove("listening");
      $("micLabel").textContent = "Parler";
      $("frenchInput").focus();
    };
    recognition.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript || "";
      if (transcript) {
        $("frenchInput").value = transcript;
        translateFrench();
      }
    };

    micBtn.addEventListener("click", () => {
      if (isListening) recognition.stop();
      else recognition.start();
    });
  }

  // --- Theme Switcher (3 Minimalist Modern Themes) ---
  const THEME_META_COLORS = {
    mogador: "#fafaf9",
    sand: "#f6f1e9",
    dark: "#0b0f14"
  };

  function applyTheme(theme) {
    const valid = THEME_META_COLORS[theme] ? theme : "mogador";
    document.documentElement.setAttribute("data-theme", valid);
    localStorage.setItem(LS_THEME, valid);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_META_COLORS[valid]);
    document.querySelectorAll(".theme-opt").forEach((b) => {
      b.classList.toggle("active", b.dataset.themeChoice === valid);
    });
  }

  // --- Darija -> French Dual-Mic Listener (MediaRecorder -> /api/listen) ---
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || "");
        resolve(res.includes(",") ? res.split(",")[1] : res);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function detectAudioFormat(mimeType) {
    const m = (mimeType || "").toLowerCase();
    if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "mp4";
    if (m.includes("webm")) return "webm";
    if (m.includes("ogg")) return "ogg";
    if (m.includes("wav")) return "wav";
    return "mp4";
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === "undefined") return "";
    const candidates = [
      "audio/mp4",
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus"
    ];
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
    }
    return "";
  }

  function setListenUi(state, subText = "") {
    const btn = $("listenDarijaBtn");
    const icon = $("listenIcon");
    const label = $("listenLabel");
    const sub = $("listenSub");
    if (state === "recording") {
      btn.classList.add("listening");
      btn.disabled = false;
      icon.textContent = "⏹️";
      label.textContent = "Arrêter";
      sub.textContent = subText || "Enregistrement…";
    } else if (state === "processing") {
      btn.classList.remove("listening");
      btn.disabled = true;
      icon.textContent = "⏳";
      label.textContent = "Traduction…";
      sub.textContent = subText || "Darija → Français";
    } else {
      btn.classList.remove("listening");
      btn.disabled = false;
      icon.textContent = "👂";
      label.textContent = "Écouter Darija";
      sub.textContent = "Darija → Français";
    }
  }

  function stopDarijaRecording() {
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    }
    isRecordingDarija = false;
  }

  async function toggleDarijaListener() {
    showError("");
    if (isRecordingDarija) {
      stopDarijaRecording();
      return;
    }
    if (!navigator.onLine) {
      showError("Connexion requise pour traduire un local en direct.");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      showError("L'enregistrement audio n'est pas supporté sur ce navigateur.");
      return;
    }

    try {
      activeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickRecorderMime();
      const opts = { audioBitsPerSecond: 24000 };
      if (mime) opts.mimeType = mime;

      recordedChunks = [];
      mediaRecorder = new MediaRecorder(activeStream, opts);
      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };
      mediaRecorder.onstop = async () => {
        if (activeStream) {
          activeStream.getTracks().forEach((t) => t.stop());
          activeStream = null;
        }
        const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || mime || "audio/mp4" });
        if (blob.size < 400) {
          setListenUi("idle");
          showError("Audio trop court — appuie, laisse la personne parler, puis appuie sur Arrêter.");
          return;
        }
        const kb = Math.max(1, Math.round(blob.size / 1024));
        setListenUi("processing", `Envoi (${kb} Ko)…`);
        try {
          const b64 = await blobToBase64(blob);
          const resp = await fetch("./api/listen", {
            method: "POST",
            headers: apiHeaders(),
            body: JSON.stringify({
              audio_base64: b64,
              format: detectAudioFormat(blob.type)
            })
          });
          if (resp.status === 401) {
            openSettings();
            throw new Error("Code PIN requis ou incorrect (clique ⚙️).");
          }
          const data = await resp.json();
          if (!resp.ok) throw new Error(data.error || "Erreur d'écoute Darija.");

          $("listenMetaTag").textContent = `🇲🇦 → 🇫🇷 Compris (${kb} Ko)`;
          $("listenFrench").textContent = data.french || "—";
          $("listenDarijaLatin").textContent = data.darija_latin ? `Entendu : ${data.darija_latin}` : "";
          $("listenDarijaArabic").textContent = data.darija_arabic || "";
          $("listenNote").textContent = data.note_fr || "";
          $("listenResultCard").classList.remove("hidden");
        } catch (err) {
          showError(err.message || "Erreur réseau.");
        } finally {
          setListenUi("idle");
        }
      };

      mediaRecorder.start();
      isRecordingDarija = true;
      recordSeconds = 0;
      setListenUi("recording", "0s / 12s · Parlez…");
      recordTimer = setInterval(() => {
        recordSeconds += 1;
        setListenUi("recording", `${recordSeconds}s / 12s · Appuie pour traduire`);
        if (recordSeconds >= 12) stopDarijaRecording();
      }, 1000);
    } catch (err) {
      setListenUi("idle");
      showError("Micro refusé ou indisponible. Autorise le micro dans Safari.");
    }
  }

  // --- Phrasebook ---
  function renderCategoryPills() {
    const wrap = $("catPills");
    wrap.innerHTML = "";
    const all = [{ id: "all", label: "Tout", emoji: "✨" }, ...phrasesData.categories];
    all.forEach((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `cat-pill${activeCat === c.id ? " active" : ""}`;
      b.textContent = `${c.emoji} ${c.label}`;
      b.addEventListener("click", () => {
        activeCat = c.id;
        renderCategoryPills();
        renderPhrases();
      });
      wrap.appendChild(b);
    });
  }

  function renderPhrases() {
    const q = ($("phraseSearch").value || "").trim().toLowerCase();
    const list = $("phraseList");
    const items = phrasesData.phrases.filter((p) => {
      const matchCat = activeCat === "all" || p.cat === activeCat;
      const matchQ =
        !q ||
        p.french.toLowerCase().includes(q) ||
        p.darija_latin.toLowerCase().includes(q) ||
        p.phonetic_fr.toLowerCase().includes(q) ||
        (p.note_fr || "").toLowerCase().includes(q);
      return matchCat && matchQ;
    });

    list.innerHTML = "";
    if (!items.length) {
      list.innerHTML = `<div class="phrase-card"><div class="muted">Aucune phrase trouvée.</div></div>`;
      return;
    }

    function createPhraseCard(p) {
      const card = document.createElement("div");
      card.className = "phrase-card";
      card.innerHTML = `
        <div class="phrase-fr"></div>
        <div class="phrase-phon"></div>
        <div class="phrase-ar" dir="rtl" lang="ar"></div>
        <div class="phrase-note"></div>
        <div class="phrase-btns">
          <button type="button" class="btn btn-ghost btn-slow">0.75× Moi</button>
          <button type="button" class="btn btn-play btn-norm">▶ 1× Eux</button>
          <button type="button" class="btn btn-ghost btn-big" style="flex:0 0 auto;">📱</button>
        </div>
      `;
      card.querySelector(".phrase-fr").textContent = p.french;
      card.querySelector(".phrase-phon").textContent = p.phonetic_fr;
      card.querySelector(".phrase-ar").textContent = p.darija_arabic;
      card.querySelector(".phrase-note").textContent = p.note_fr || "";

      card.querySelector(".btn-slow").addEventListener("click", () =>
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 0.75 }).catch(() => {})
      );
      card.querySelector(".btn-norm").addEventListener("click", () =>
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 1.0 }).catch(() => {})
      );
      card.querySelector(".btn-big").addEventListener("click", () => openShowModal(p));
      return card;
    }

    // Group by context/category with clear section headers
    const catsToRender = activeCat === "all"
      ? phrasesData.categories
      : phrasesData.categories.filter((c) => c.id === activeCat);

    catsToRender.forEach((cat) => {
      const group = items.filter((p) => p.cat === cat.id);
      if (!group.length) return;
      const head = document.createElement("div");
      head.className = "cat-section-head";
      head.innerHTML = `<span>${cat.emoji} ${cat.label}</span><span class="cat-count">${group.length}</span>`;
      list.appendChild(head);
      group.forEach((p) => list.appendChild(createPhraseCard(p)));
    });
  }

  function openShowModal(p) {
    currentModalPhrase = p;
    const cat = phrasesData.categories.find((c) => c.id === p.cat);
    $("modalCat").textContent = cat ? `${cat.emoji} ${cat.label}` : "Essaouira";
    $("modalArabic").textContent = p.darija_arabic;
    $("modalPhonetic").textContent = p.phonetic_fr;
    $("modalFrench").textContent = p.french;
    $("modalNote").textContent = p.note_fr || "";
    $("showModalCard").classList.remove("flipped");
    $("showModal").classList.remove("hidden");
  }

  // --- Duolingo-Style Game (100% Offline) ---
  function loadGameStats() {
    try {
      return JSON.parse(localStorage.getItem(LS_GAME) || '{"xp":0,"streak":0,"mastered":[]}');
    } catch {
      return { xp: 0, streak: 0, mastered: [] };
    }
  }

  function saveGameStats(stats) {
    localStorage.setItem(LS_GAME, JSON.stringify(stats));
    renderGameStats();
  }

  function renderGameStats() {
    const s = loadGameStats();
    $("statStreak").textContent = String(s.streak || 0);
    $("statXp").textContent = String(s.xp || 0);
    $("statMastered").textContent = String((s.mastered || []).length);
  }

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function populateGameCategories() {
    const sel = $("gameCatSelect");
    sel.innerHTML = `<option value="all">✨ Tous les thèmes (${phrasesData.phrases.length} phrases)</option>`;
    phrasesData.categories.forEach((c) => {
      const count = phrasesData.phrases.filter((p) => p.cat === c.id).length;
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = `${c.emoji} ${c.label} (${count})`;
      sel.appendChild(opt);
    });
  }

  function startGame() {
    const cat = $("gameCatSelect").value;
    let pool = cat === "all" ? phrasesData.phrases : phrasesData.phrases.filter((p) => p.cat === cat);
    if (pool.length < 4) pool = phrasesData.phrases;

    const chosen = shuffle(pool).slice(0, 5);
    const types = ["fr_to_da", "audio_to_fr", "builder", "fr_to_da", "audio_to_fr"];
    gameState = {
      questions: chosen.map((phrase, idx) => ({
        phrase,
        type: (phrase.words && phrase.words.length >= 2) ? types[idx % types.length] : "fr_to_da"
      })),
      index: 0,
      hearts: 3,
      correctCount: 0,
      answered: false,
      builderSelected: []
    };

    $("gameHome").classList.add("hidden");
    $("gameSummary").classList.add("hidden");
    $("gamePlay").classList.remove("hidden");
    renderGameQuestion();
  }

  function renderGameQuestion() {
    const q = gameState.questions[gameState.index];
    gameState.answered = false;
    gameState.builderSelected = [];

    const pct = (gameState.index / gameState.questions.length) * 100;
    $("gameProgressBar").style.width = `${pct}%`;
    $("gameHearts").textContent = "❤️".repeat(Math.max(0, gameState.hearts)) + "🤍".repeat(Math.max(0, 3 - gameState.hearts));
    $("gameFeedback").classList.add("hidden");
    $("gameNextBtn").classList.add("hidden");
    $("gameOptions").innerHTML = "";
    $("gameBuilder").classList.add("hidden");
    $("gameAudioBtn").classList.add("hidden");

    const distractors = shuffle(phrasesData.phrases.filter((p) => p.id !== q.phrase.id)).slice(0, 3);
    const choices = shuffle([q.phrase, ...distractors]);

    if (q.type === "audio_to_fr") {
      $("gameTypeBadge").textContent = "🎧 Écoute & Comprends";
      $("gamePrompt").textContent = `Que signifie « ${q.phrase.phonetic_fr} » ?`;
      $("gameAudioBtn").classList.remove("hidden");
      $("gameAudioBtn").onclick = () =>
        playDarijaAudio({ phraseId: q.phrase.id, arabicText: q.phrase.darija_arabic, rate: 0.9 }).catch(() => {});
      choices.forEach((c) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "opt-btn";
        btn.textContent = c.french;
        btn.addEventListener("click", () => handleMcqAnswer(btn, c.id === q.phrase.id, q.phrase));
        $("gameOptions").appendChild(btn);
      });
    } else if (q.type === "builder") {
      $("gameTypeBadge").textContent = "🧩 Construis la phrase";
      $("gamePrompt").textContent = q.phrase.french;
      $("gameBuilder").classList.remove("hidden");
      renderBuilder(q.phrase);
    } else {
      $("gameTypeBadge").textContent = "💬 Traduis en Darija";
      $("gamePrompt").textContent = q.phrase.french;
      choices.forEach((c) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "opt-btn";
        btn.textContent = `${c.phonetic_fr}  (${c.darija_arabic})`;
        btn.addEventListener("click", () => handleMcqAnswer(btn, c.id === q.phrase.id, q.phrase));
        $("gameOptions").appendChild(btn);
      });
    }
  }

  function renderBuilder(phrase) {
    const answerEl = $("builderAnswer");
    const bankEl = $("builderBank");
    const tiles = shuffle(phrase.words.map((w, idx) => ({ w, idx })));

    function draw() {
      answerEl.innerHTML = "";
      gameState.builderSelected.forEach((tile, pos) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "tile-btn";
        b.textContent = tile.w;
        b.addEventListener("click", () => {
          if (gameState.answered) return;
          gameState.builderSelected.splice(pos, 1);
          draw();
        });
        answerEl.appendChild(b);
      });

      bankEl.innerHTML = "";
      tiles.forEach((tile) => {
        const isUsed = gameState.builderSelected.some((s) => s.idx === tile.idx);
        const b = document.createElement("button");
        b.type = "button";
        b.className = `tile-btn${isUsed ? " used" : ""}`;
        b.textContent = tile.w;
        b.addEventListener("click", () => {
          if (gameState.answered || isUsed) return;
          gameState.builderSelected.push(tile);
          draw();
        });
        bankEl.appendChild(b);
      });
    }

    draw();
    $("builderCheckBtn").onclick = () => {
      if (gameState.answered) return;
      const attempt = gameState.builderSelected.map((t) => t.w).join(" ");
      const target = phrase.words.join(" ");
      finalizeAnswer(attempt === target, phrase);
    };
  }

  function handleMcqAnswer(clickedBtn, isCorrect, phrase) {
    if (gameState.answered) return;
    clickedBtn.classList.add(isCorrect ? "correct" : "wrong");
    finalizeAnswer(isCorrect, phrase);
  }

  function finalizeAnswer(isCorrect, phrase) {
    gameState.answered = true;
    const fb = $("gameFeedback");
    fb.classList.remove("hidden", "ok", "ko");

    const stats = loadGameStats();
    if (isCorrect) {
      gameState.correctCount += 1;
      stats.xp = (stats.xp || 0) + 10;
      if (!stats.mastered.includes(phrase.id)) stats.mastered.push(phrase.id);
      fb.classList.add("ok");
      fb.textContent = `✅ Bravo ! ${phrase.phonetic_fr} — ${phrase.darija_arabic}`;
    } else {
      gameState.hearts = Math.max(0, gameState.hearts - 1);
      fb.classList.add("ko");
      fb.textContent = `❌ Réponse : ${phrase.phonetic_fr} (${phrase.french})`;
    }
    saveGameStats(stats);

    $("gameHearts").textContent = "❤️".repeat(Math.max(0, gameState.hearts)) + "🤍".repeat(Math.max(0, 3 - gameState.hearts));
    $("gameNextBtn").classList.remove("hidden");
    $("gameNextBtn").scrollIntoView({ behavior: "smooth", block: "nearest" });
    playDarijaAudio({ phraseId: phrase.id, arabicText: phrase.darija_arabic, rate: 0.9 }).catch(() => {});
  }

  function nextQuestion() {
    if (gameState.hearts <= 0 || gameState.index + 1 >= gameState.questions.length) {
      const stats = loadGameStats();
      if (gameState.correctCount >= 3) stats.streak = (stats.streak || 0) + 1;
      saveGameStats(stats);

      $("gameProgressBar").style.width = "100%";
      $("gamePlay").classList.add("hidden");
      $("gameSummary").classList.remove("hidden");
      $("summaryTitle").textContent =
        gameState.correctCount >= 4 ? "🎉 Wakha ! Prêt pour Essaouira !" : "👏 Bien joué !";
      $("summaryText").textContent = `Score : ${gameState.correctCount} / ${gameState.questions.length} (+${gameState.correctCount * 10} XP).`;
      return;
    }
    gameState.index += 1;
    renderGameQuestion();
  }

  // --- Settings & Offline Status ---
  function openSettings() {
    $("pinInput").value = getPin();
    $("settingsModal").classList.remove("hidden");
    refreshServerStatus();
  }

  async function refreshServerStatus() {
    const box = $("serverStatusBox");
    if (!navigator.onLine) {
      box.textContent = "Mode hors-ligne actif. Le guide 'Sur place', le Jeu et ton historique fonctionnent sans data.";
      return;
    }
    try {
      const r = await fetch("./api/health");
      const h = await r.json();
      box.innerHTML = [
        `Serveur : <strong>OK</strong>`,
        `OpenRouter : <strong>${h.hasOpenRouter ? "✅ Prêt" : "⚠️ Clé manquante (.env)"}</strong>`,
        `ElevenLabs : <strong>${h.hasElevenLabs ? "✅ Prêt" : "⚠️ Clé manquante (.env)"}</strong>`,
        `Audio hors-ligne généré : <strong>${h.bundledAudioCount} / ${phrasesData.phrases.length} MP3</strong>`
      ].join("<br>");
    } catch {
      box.textContent = "Serveur inaccessible (mode hors-ligne).";
    }
  }

  async function updateOfflineBadge() {
    const badge = $("offlineBadge");
    if (!navigator.onLine) {
      badge.textContent = "✈️ Hors-ligne";
      badge.className = "offline-badge offline";
      return;
    }
    try {
      if ("caches" in window) {
        const cache = await caches.open("darija-essaouira-v2");
        const keys = await cache.keys();
        const mp3Count = keys.filter((k) => k.url.endsWith(".mp3")).length;
        if (keys.length >= 5) {
          badge.textContent = mp3Count > 0 ? `✓ Prêt (${mp3Count} MP3)` : "✓ App en cache";
          badge.className = "offline-badge ready";
          return;
        }
      }
    } catch {
      // ignore
    }
    badge.textContent = "En ligne";
    badge.className = "offline-badge";
  }

  async function initServiceWorker() {
    if ("serviceWorker" in navigator) {
      try {
        await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      } catch {
        // Ignore on unsupported origins
      }
    }
    setTimeout(updateOfflineBadge, 800);
    window.addEventListener("online", updateOfflineBadge);
    window.addEventListener("offline", updateOfflineBadge);
  }

  // --- Bootstrap ---
  async function init() {
    initTabs();
    initVoiceInput();
    applyTheme(localStorage.getItem(LS_THEME) || "mogador");
    renderHistory();
    renderGameStats();

    // Dual-mic Darija listener & theme picker
    $("listenDarijaBtn").addEventListener("click", toggleDarijaListener);
    $("closeListenBtn").addEventListener("click", () => $("listenResultCard").classList.add("hidden"));
    document.querySelectorAll(".theme-opt").forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
    });

    // Translator controls
    $("modeMeBtn").addEventListener("click", () => setMode("me"));
    $("modeLocalBtn").addEventListener("click", () => setMode("local"));
    $("translateBtn").addEventListener("click", translateFrench);
    $("frenchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        translateFrench();
      }
    });
    $("clearInputBtn").addEventListener("click", () => {
      $("frenchInput").value = "";
      $("frenchInput").focus();
      showError("");
    });
    $("playResultBtn").addEventListener("click", playCurrentResult);
    $("flipBtn").addEventListener("click", () => $("resultCard").classList.toggle("flipped"));
    $("speedBtn").addEventListener("click", () => {
      playbackRate = playbackRate === 0.75 ? 1.0 : 0.75;
      $("speedBtn").textContent = `${playbackRate}×`;
    });
    $("clearHistoryBtn").addEventListener("click", () => {
      localStorage.removeItem(LS_HISTORY);
      renderHistory();
    });

    // Phrasebook search & modal
    $("phraseSearch").addEventListener("input", renderPhrases);
    $("modalCloseBtn").addEventListener("click", () => $("showModal").classList.add("hidden"));
    $("modalFlipBtn").addEventListener("click", () => $("showModalCard").classList.toggle("flipped"));
    $("showModal").addEventListener("click", (e) => {
      if (e.target === $("showModal")) $("showModal").classList.add("hidden");
    });
    $("modalPlaySlowBtn").addEventListener("click", () => {
      if (currentModalPhrase) {
        playDarijaAudio({ phraseId: currentModalPhrase.id, arabicText: currentModalPhrase.darija_arabic, rate: 0.75 }).catch(() => {});
      }
    });
    $("modalPlayNormalBtn").addEventListener("click", () => {
      if (currentModalPhrase) {
        playDarijaAudio({ phraseId: currentModalPhrase.id, arabicText: currentModalPhrase.darija_arabic, rate: 1.0 }).catch(() => {});
      }
    });

    // Game controls
    $("startGameBtn").addEventListener("click", startGame);
    $("gameNextBtn").addEventListener("click", nextQuestion);
    $("playAgainBtn").addEventListener("click", startGame);
    $("backGameHomeBtn").addEventListener("click", () => {
      $("gameSummary").classList.add("hidden");
      $("gameHome").classList.remove("hidden");
    });

    // Settings controls
    $("settingsBtn").addEventListener("click", openSettings);
    $("settingsCloseBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
    $("settingsModal").addEventListener("click", (e) => {
      if (e.target === $("settingsModal")) $("settingsModal").classList.add("hidden");
    });
    $("savePinBtn").addEventListener("click", () => {
      localStorage.setItem(LS_PIN, $("pinInput").value.trim());
      $("settingsModal").classList.add("hidden");
      showError("");
    });
    $("precacheBtn").addEventListener("click", async () => {
      if ("serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
      await updateOfflineBadge();
      await refreshServerStatus();
    });

    // Load offline phrasebook JSON
    try {
      const resp = await fetch("./phrases.json");
      phrasesData = await resp.json();
      renderCategoryPills();
      renderPhrases();
      populateGameCategories();
    } catch {
      $("phraseList").innerHTML = `<div class="phrase-card">Erreur de chargement des phrases.</div>`;
    }

    initServiceWorker();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
