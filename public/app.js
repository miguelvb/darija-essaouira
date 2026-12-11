/* Essaouira Darija — 4-Tab Offline-First PWA (Traduire, Conversation, Sur place, Jeu) */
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

  const THEME_META_COLORS = {
    mogador: "#fafaf9",
    sand: "#f6f1e9",
    dark: "#080b12"
  };

  let phrasesData = { categories: [], phrases: [] };
  let activeCat = "all";

  // Solo Translator state (Tab 1)
  let soloMode = "me"; // "me" (80%) | "local" (100%)
  let soloRate = 0.8;
  let soloResult = null;
  let modalRate = 1.0;

  // Conversation state (Tab 2) — all speeds >= 0.5 so iOS Safari never mutes audio
  const SPEED_STEPS = [1.0, 0.8, 0.65, 0.5];
  let faceToFace = true;
  let scriptMode = "latin"; // "latin" (abc) | "arabic" (عربي)
  let convoRate = 1.0;
  let convoDarija = null;
  let convoResetTimer = null;

  let currentModalPhrase = null;
  let audioEl = new Audio();
  let activeObjectUrl = null;
  let activeAudioTarget = null; // "solo" | "modal" | "convo" | "game" | "other"
  let activeAudioRate = 1.0;
  let soloLoopEnabled = false;
  let modalLoopEnabled = false;
  let loopDelayTimer = null;
  const LOOP_DELAY_MS = 3500;
  const SW_CACHE_NAME = "darija-essaouira-v11";

  // iOS-Safe Web Audio Engine (NO createMediaElementSource — avoids iOS Safari blob silence bug!)
  // Uses AudioBufferSourceNode + GainNode(2.2x) + Compressor for 100% speed (auto-plays reliably
  // even after async fetch on iOS Safari!), and clean un-hijacked HTMLAudioElement for slow speeds
  // (50%/65%/80%) so preservesPitch stays crystal clear.
  let audioCtx = null;
  let activeBufferSource = null;
  let audioBoostEnabled = true;
  let audioPrimed = false;
  const SILENT_WAV = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

  function ensureAudioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state !== "running") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  // Call synchronously inside user tap handlers so iOS Safari unlocks BOTH Web Audio & <audio>
  function unlockAudio() {
    try {
      const ctx = ensureAudioCtx();
      if (ctx) {
        const buf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      }
    } catch {
      // ignore
    }
    if (!audioPrimed) {
      audioPrimed = true;
      try {
        audioEl.src = SILENT_WAV;
        const p = audioEl.play();
        if (p && p.then) {
          p.then(() => {
            audioEl.pause();
            audioEl.currentTime = 0;
          }).catch(() => {
            audioPrimed = false;
          });
        }
      } catch {
        audioPrimed = false;
      }
    }
  }

  function stopBufferSource() {
    if (activeBufferSource) {
      try {
        activeBufferSource.onended = null;
        activeBufferSource.stop();
      } catch {
        // ignore
      }
      activeBufferSource = null;
    }
  }

  // French voice recognition (shared cleanly between Tab 1 and Tab 2)
  let recognition = null;
  let activeFrTarget = null; // "solo" | "convo" | null
  let gotFrResult = false;
  let latestFrTranscript = "";
  let submittedFrSession = false;

  // Darija MediaRecorder listener (Tab 2)
  let mediaRecorder = null;
  let recordedChunks = [];
  let isRecordingDarija = false;
  let isStartingDarija = false;
  let recordTimer = null;
  let recordSeconds = 0;
  let activeStream = null;

  // Game state (Tab 4)
  let gameState = {
    questions: [],
    index: 0,
    hearts: 3,
    correctCount: 0,
    answered: false,
    builderSelected: []
  };

  const $ = (id) => document.getElementById(id);

  // --- IndexedDB ---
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
      // Ignore quota/private-mode errors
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

  function showSoloError(msg) {
    const el = $("soloError");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function showConvoError(msg) {
    const el = $("convoError");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function cancelLoopTimer() {
    if (loopDelayTimer) {
      clearTimeout(loopDelayTimer);
      loopDelayTimer = null;
    }
  }

  function stopAllAudio() {
    cancelLoopTimer();
    stopBufferSource();
    audioEl.pause();
    if (audioEl.readyState > 0) {
      try {
        audioEl.currentTime = 0;
      } catch {
        // ignore
      }
    }
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    activeAudioTarget = null;
    updateAudioButtonsUi();
  }

  function stopAllMics() {
    if (recognition && activeFrTarget) {
      try {
        recognition.abort ? recognition.abort() : recognition.stop();
      } catch {
        // ignore
      }
      activeFrTarget = null;
      $("soloMicBtn")?.classList.remove("listening");
      if ($("soloMicLabel")) $("soloMicLabel").textContent = "Parler FR";
      setConvoFrenchMicUi("idle");
    }
    if (isRecordingDarija || isStartingDarija) {
      stopDarijaRecording(true);
    }
  }

  function ratePct(rate) {
    return `${Math.round(rate * 100)}%`;
  }

  function updateSpeedPillsUi() {
    document.querySelectorAll("#soloSpeedPills .speed-pill").forEach((b) => {
      b.classList.toggle("active", Math.abs(Number(b.dataset.rate) - soloRate) < 0.02);
    });
    document.querySelectorAll("#modalSpeedPills .speed-pill").forEach((b) => {
      b.classList.toggle("active", Math.abs(Number(b.dataset.rate) - modalRate) < 0.02);
    });
    const convoBtn = $("speedToggleBtn");
    if (convoBtn) convoBtn.textContent = ratePct(convoRate);
  }

  function updateAudioButtonsUi() {
    const isPlaying = Boolean(activeBufferSource) || (!audioEl.paused && !audioEl.ended);
    const isPausedMid = !activeBufferSource && audioEl.paused && audioEl.currentTime > 0 && !audioEl.ended;

    // Solo button
    const soloText = $("soloPlayText");
    const soloIcon = $("soloPlayIcon");
    if (soloText && soloIcon) {
      if (activeAudioTarget === "solo" && isPlaying) {
        soloText.textContent = `Pause (${ratePct(soloRate)})`;
        soloIcon.textContent = "⏸";
      } else if (activeAudioTarget === "solo" && loopDelayTimer) {
        soloText.textContent = "Répète… (3,5s) · Pause";
        soloIcon.textContent = "⏸";
      } else if (activeAudioTarget === "solo" && isPausedMid) {
        soloText.textContent = "Reprendre";
        soloIcon.textContent = "▶";
      } else {
        soloText.textContent = `Écouter (${ratePct(soloRate)})`;
        soloIcon.textContent = "▶";
      }
    }

    // Modal button
    const modalBtn = $("modalPlayNormalBtn");
    if (modalBtn) {
      if (activeAudioTarget === "modal" && isPlaying) {
        modalBtn.textContent = `⏸ Pause (${ratePct(modalRate)})`;
      } else if (activeAudioTarget === "modal" && loopDelayTimer) {
        modalBtn.textContent = "⏸ Répète… (3,5s)";
      } else if (activeAudioTarget === "modal" && isPausedMid) {
        modalBtn.textContent = "▶ Reprendre";
      } else {
        modalBtn.textContent = `▶ Écouter (${ratePct(modalRate)})`;
      }
    }

    // Game audio quiz button
    const gameAudioBtn = $("gameAudioBtn");
    if (gameAudioBtn && !gameAudioBtn.classList.contains("hidden")) {
      gameAudioBtn.textContent =
        activeAudioTarget === "game" && isPlaying ? "🔊 Lecture…" : "🔊 Écouter la phrase";
    }

    $("soloLoopBtn")?.classList.toggle("active", soloLoopEnabled);
    $("modalLoopBtn")?.classList.toggle("active", modalLoopEnabled);
    updateSpeedPillsUi();
  }

  audioEl.addEventListener("loadedmetadata", () => {
    audioEl.playbackRate = activeAudioRate;
  });
  audioEl.addEventListener("play", updateAudioButtonsUi);
  audioEl.addEventListener("pause", updateAudioButtonsUi);
  audioEl.addEventListener("ended", () => {
    const shouldLoop =
      (activeAudioTarget === "solo" && soloLoopEnabled) ||
      (activeAudioTarget === "modal" && modalLoopEnabled);
    if (shouldLoop && audioEl.src) {
      cancelLoopTimer();
      loopDelayTimer = setTimeout(() => {
        loopDelayTimer = null;
        const stillLooping =
          (activeAudioTarget === "solo" && soloLoopEnabled) ||
          (activeAudioTarget === "modal" && modalLoopEnabled);
        if (!stillLooping) {
          updateAudioButtonsUi();
          return;
        }
        audioEl.currentTime = 0;
        audioEl.playbackRate = activeAudioRate;
        audioEl.play().catch(() => updateAudioButtonsUi());
      }, LOOP_DELAY_MS);
    }
    updateAudioButtonsUi();
  });

  async function playBlob(blob, rate = 1.0, target = "other") {
    cancelLoopTimer();
    stopBufferSource();
    activeAudioTarget = target;
    activeAudioRate = Math.max(0.5, rate);

    // Path 1: At 100% speed with Boost ON (default in Conversation!), play via Web Audio
    // AudioBufferSourceNode -> Gain(2.2x) -> Compressor. Works 100% on iOS Safari even
    // after async fetch(), with zero createMediaElementSource silence bug!
    if (audioBoostEnabled && Math.abs(activeAudioRate - 1.0) < 0.02) {
      try {
        const ctx = ensureAudioCtx();
        if (ctx) {
          if (ctx.state !== "running") await ctx.resume();
          const arr = await blob.arrayBuffer();
          const audioBuf = await ctx.decodeAudioData(arr.slice(0));
          const src = ctx.createBufferSource();
          src.buffer = audioBuf;
          const gain = ctx.createGain();
          gain.gain.value = 2.2;
          const comp = ctx.createDynamicsCompressor();
          comp.threshold.value = -10;
          comp.knee.value = 12;
          comp.ratio.value = 8;
          comp.attack.value = 0.003;
          comp.release.value = 0.15;
          src.connect(gain);
          gain.connect(comp);
          comp.connect(ctx.destination);
          activeBufferSource = src;
          src.onended = () => {
            if (activeBufferSource === src) activeBufferSource = null;
            const shouldLoop =
              (activeAudioTarget === "solo" && soloLoopEnabled) ||
              (activeAudioTarget === "modal" && modalLoopEnabled);
            if (shouldLoop) {
              cancelLoopTimer();
              loopDelayTimer = setTimeout(() => {
                loopDelayTimer = null;
                playBlob(blob, activeAudioRate, activeAudioTarget).catch(() => updateAudioButtonsUi());
              }, LOOP_DELAY_MS);
            }
            updateAudioButtonsUi();
          };
          src.start(0);
          updateAudioButtonsUi();
          return;
        }
      } catch {
        // Fall through cleanly to native HTMLAudioElement below
      }
    }

    // Path 2: Clean, un-hijacked HTMLAudioElement (preserves pitch at 50%/65%/80%!)
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = URL.createObjectURL(blob);
    audioEl.pause();
    audioEl.src = activeObjectUrl;
    audioEl.volume = 1.0;
    audioEl.preservesPitch = true;
    audioEl.webkitPreservesPitch = true;
    audioEl.defaultPlaybackRate = activeAudioRate;
    audioEl.playbackRate = activeAudioRate;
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

  async function playDarijaAudio({ phraseId = null, arabicText = "", rate = 1.0, target = "other" }) {
    if (phraseId) {
      try {
        const resp = await fetch(`./audio/${phraseId}.mp3`);
        if (resp.ok && (resp.headers.get("content-type") || "").includes("audio")) {
          const blob = await resp.blob();
          if (blob.size > 500) {
            await playBlob(blob, rate, target);
            return "bundled";
          }
        }
      } catch {
        // continue
      }
    }

    const cacheKey = arabicText.trim();
    if (cacheKey) {
      const cachedBlob = await idbGet(STORE_AUDIO, cacheKey);
      if (cachedBlob) {
        await playBlob(cachedBlob, rate, target);
        return "idb";
      }
    }

    if (navigator.onLine && cacheKey) {
      const resp = await fetch("./api/tts", {
        method: "POST",
        headers: apiHeaders(),
        body: JSON.stringify({ text: cacheKey })
      });
      if (resp.status === 401) {
        openSettings();
        throw new Error("Entre ton code PIN dans ⚙️.");
      }
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || "Erreur audio ElevenLabs.");
      }
      const blob = await resp.blob();
      await idbPut(STORE_AUDIO, cacheKey, blob);
      await playBlob(blob, rate, target);
      return "live";
    }

    speakFallback(arabicText, rate);
    return "fallback";
  }

  // Shared French -> Darija lookup (Phrasebook -> IndexedDB -> /api/translate)
  async function resolveFrenchToDarija(text) {
    const key = text.toLowerCase();
    const builtIn = phrasesData.phrases.find((p) => p.french.toLowerCase() === key);
    if (builtIn) return { data: builtIn, tag: "Guide hors-ligne · 0 Ko" };

    const cached = await idbGet(STORE_TRANS, key);
    if (cached) return { data: cached, tag: "Cache local · 0 Ko" };

    if (!navigator.onLine) {
      throw new Error(`Hors-ligne : utilise l'onglet « Sur place » (${phrasesData.phrases.length} phrases).`);
    }

    const resp = await fetch("./api/translate", {
      method: "POST",
      headers: apiHeaders(),
      body: JSON.stringify({ text })
    });
    if (resp.status === 401) {
      openSettings();
      throw new Error("Code PIN requis ou incorrect (⚙️).");
    }
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || "Erreur de traduction.");
    await idbPut(STORE_TRANS, key, data);
    return { data, tag: data.cached ? "Cache serveur" : "En ligne" };
  }

  // --- Theme Switcher ---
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

  // --- Tabs ---
  function initTabs() {
    document.querySelectorAll(".tab-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        stopAllAudio();
        stopAllMics();
        const tab = btn.dataset.tab;
        document.querySelectorAll(".tab-item").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tab}`));
      });
    });
  }

  // =========================================================================
  // TAB 1: SOLO TRANSLATOR (FR -> DARIJA)
  // =========================================================================
  function setSoloMode(nextMode) {
    soloMode = nextMode;
    soloRate = soloMode === "me" ? 0.8 : 1.0;
    $("modeMeBtn").classList.toggle("active", soloMode === "me");
    $("modeMeBtn").setAttribute("aria-selected", String(soloMode === "me"));
    $("modeLocalBtn").classList.toggle("active", soloMode === "local");
    $("modeLocalBtn").setAttribute("aria-selected", String(soloMode === "local"));
    $("soloResultCard").classList.toggle("local-mode", soloMode === "local");
    if (activeAudioTarget === "solo") {
      activeAudioRate = soloRate;
      audioEl.playbackRate = soloRate;
    }
    updateAudioButtonsUi();
  }

  function renderSoloResult(item, sourceTag) {
    stopAllAudio();
    soloResult = item;
    $("soloResultCard").classList.remove("hidden", "flipped");
    $("soloCacheTag").textContent = sourceTag;
    $("resPhonetic").textContent = item.phonetic_fr || item.darija_latin || "";
    $("resArabic").textContent = item.darija_arabic || "";
    $("resLatin").textContent = item.darija_latin ? `Arabizi : ${item.darija_latin}` : "";
    $("resLiteral").textContent = item.literal_fr ? `Mot à mot : « ${item.literal_fr} »` : "";
    $("resNote").textContent = item.note_fr || "";
    $("resFrenchEcho").textContent = `FR : ${item.french}`;
    setSoloMode(soloMode);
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
        <span>▶</span>
      `;
      row.querySelector(".history-item-fr").textContent = item.french;
      row.querySelector(".history-item-da").textContent = item.phonetic_fr || item.darija_latin;
      row.addEventListener("click", () => {
        $("soloFrenchInput").value = item.french;
        renderSoloResult(item, "Cache local · 0 Ko");
        playSoloResult();
      });
      el.appendChild(row);
    });
  }

  async function translateSolo(explicitText = null) {
    const text = (explicitText !== null ? explicitText : $("soloFrenchInput").value).trim();
    if (!text) return;
    showSoloError("");
    const btn = $("soloTranslateBtn");
    btn.disabled = true;
    btn.textContent = "…";

    try {
      const { data, tag } = await resolveFrenchToDarija(text);
      renderSoloResult(data, tag);
      saveToHistory(data);
    } catch (err) {
      showSoloError(err.message || "Erreur réseau.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Traduire →";
    }
  }

  async function playSoloResult() {
    unlockAudio();
    if (!soloResult) return;

    // If currently playing (buffer or element) or waiting in loop gap -> Pause/Stop!
    if (activeAudioTarget === "solo" && (activeBufferSource || !audioEl.paused || loopDelayTimer)) {
      cancelLoopTimer();
      stopBufferSource();
      audioEl.pause();
      updateAudioButtonsUi();
      return;
    }
    // If paused mid-track -> Resume!
    if (activeAudioTarget === "solo" && audioEl.paused && audioEl.currentTime > 0 && !audioEl.ended) {
      audioEl.playbackRate = soloRate;
      audioEl.play().catch(() => {});
      return;
    }

    const btn = $("soloPlayBtn");
    const label = $("soloPlayText");
    btn.disabled = true;
    label.textContent = "Audio…";
    showSoloError("");
    try {
      await playDarijaAudio({
        phraseId: soloResult.id || null,
        arabicText: soloResult.darija_arabic || "",
        rate: soloRate,
        target: "solo"
      });
    } catch (err) {
      showSoloError(err.message || "Audio indisponible.");
    } finally {
      btn.disabled = false;
      updateAudioButtonsUi();
    }
  }

  // =========================================================================
  // TAB 2: SPLIT-SCREEN CONVERSATION MODE (Walkie-Talkie Red/Green + Waiting + Fresh Fade)
  // =========================================================================
  function triggerFreshEffect(textEl, badgeEl) {
    if (textEl) {
      textEl.classList.remove("fresh-arrival");
      void textEl.offsetWidth; // restart CSS animation cleanly
      textEl.classList.add("fresh-arrival");
    }
    if (badgeEl) {
      badgeEl.classList.remove("hidden");
      badgeEl.style.animation = "none";
      void badgeEl.offsetWidth;
      badgeEl.style.animation = "";
    }
  }

  function setConvoFrenchMicUi(state, text = "") {
    const btn = $("convoMicBtn");
    const svg = $("convoSvgMic");
    const ico = $("convoStateIco");
    const lbl = $("convoMicLabel");
    btn.classList.remove("recording", "sent");
    lbl.classList.remove("recording-txt", "sent-txt");

    if (state === "recording") {
      btn.classList.add("recording");
      svg.classList.add("hidden");
      ico.classList.remove("hidden");
      ico.textContent = "⏹";
      lbl.classList.add("recording-txt");
      lbl.textContent = text || "● ENREGISTREMENT… (Appuie pour envoyer)";
    } else if (state === "sent") {
      btn.classList.add("sent");
      svg.classList.add("hidden");
      ico.classList.remove("hidden");
      ico.textContent = "✓";
      lbl.classList.add("sent-txt");
      lbl.textContent = text || "✓ Envoyé · Traduction…";
    } else {
      svg.classList.remove("hidden");
      ico.classList.add("hidden");
      lbl.textContent = text || "Appuie pour parler";
    }
  }

  function renderConvoDarija(isFresh = false) {
    const mainEl = $("darijaMainText");
    const subEl = $("darijaSubText");
    const playBtn = $("playDarijaPaneBtn");
    $("darijaWaiting").classList.add("hidden");

    if (!convoDarija || (!convoDarija.darija_arabic && !convoDarija.phonetic_fr && !convoDarija.darija_latin)) {
      mainEl.textContent = "Salam ! Appuie sur le micro…";
      mainEl.className = "convo-text empty";
      subEl.textContent = "";
      playBtn.classList.add("hidden");
      return;
    }

    playBtn.classList.toggle("hidden", !convoDarija.darija_arabic);
    if (scriptMode === "arabic") {
      mainEl.textContent = convoDarija.darija_arabic || convoDarija.phonetic_fr || "";
      mainEl.className = "convo-text arabic-mode";
      subEl.textContent = convoDarija.phonetic_fr || convoDarija.darija_latin || "";
    } else {
      mainEl.textContent = convoDarija.phonetic_fr || convoDarija.darija_latin || "";
      mainEl.className = "convo-text";
      subEl.textContent = convoDarija.darija_arabic || "";
    }
    if (isFresh) triggerFreshEffect(mainEl, $("darijaFreshBadge"));
  }

  function renderConvoFrench(frenchText, subText = "", statusTag = "", isFresh = false) {
    const mainEl = $("frenchMainText");
    $("frenchWaiting").classList.add("hidden");
    mainEl.textContent = frenchText;
    mainEl.className = "convo-text";
    $("frenchSubText").textContent = subText;
    $("convoStatusTag").textContent = statusTag;
    if (isFresh) triggerFreshEffect(mainEl, $("frenchFreshBadge"));
  }

  async function translateConvo(explicitText = null) {
    const text = (explicitText !== null ? explicitText : $("convoFrenchInput").value).trim();
    if (!text) return;
    // Clear input immediately so the next turn starts blank and never re-sends old text
    $("convoFrenchInput").value = "";
    unlockAudio();
    showConvoError("");

    // Show French immediately on BOTH sides + waiting clock on Darija side!
    setConvoFrenchMicUi("sent", "✓ Envoyé · Traduction…");
    renderConvoFrench(text, "", "Envoi…", false);
    $("darijaEchoFr").textContent = `FR : ${text}`;
    $("darijaEchoFr").classList.remove("hidden");
    $("darijaMainText").textContent = "";
    $("darijaSubText").textContent = "";
    $("darijaFreshBadge").classList.add("hidden");
    $("darijaWaiting").classList.remove("hidden");
    $("convoTranslateBtn").disabled = true;

    try {
      const { data, tag } = await resolveFrenchToDarija(text);
      convoDarija = data;
      renderConvoDarija(true);
      renderConvoFrench(data.french, data.note_fr || (data.literal_fr ? `Mot à mot : ${data.literal_fr}` : ""), tag, false);
      saveToHistory(data);
      playDarijaAudio({ phraseId: data.id || null, arabicText: data.darija_arabic, rate: convoRate, target: "convo" }).catch((err) => {
        showConvoError(err && err.name === "NotAllowedError" ? "Appuie sur 🔊 en haut pour écouter." : (err && err.message) || "Appuie sur 🔊 pour écouter.");
      });
    } catch (err) {
      $("darijaWaiting").classList.add("hidden");
      showConvoError(err.message || "Erreur réseau.");
      $("convoStatusTag").textContent = "";
    } finally {
      $("convoTranslateBtn").disabled = false;
      if (convoResetTimer) clearTimeout(convoResetTimer);
      convoResetTimer = setTimeout(() => {
        convoResetTimer = null;
        if (activeFrTarget !== "convo") setConvoFrenchMicUi("idle");
      }, 900);
    }
  }

  // Shared French Web Speech Recognition for both Solo & Conversation tabs
  function initFrenchSpeech() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

    function resetMicUi() {
      activeFrTarget = null;
      gotFrResult = false;
      latestFrTranscript = "";
      submittedFrSession = false;
      $("soloMicBtn").classList.remove("listening");
      $("soloMicLabel").textContent = "Parler FR";
      setConvoFrenchMicUi("idle");
    }

    function submitPendingFr(target) {
      if (submittedFrSession) return false;
      const inputEl = target === "solo" ? $("soloFrenchInput") : $("convoFrenchInput");
      const text = (latestFrTranscript || (inputEl ? inputEl.value : "")).trim();
      if (!text) return false;
      submittedFrSession = true;
      gotFrResult = true;
      latestFrTranscript = "";
      if (target === "solo") {
        $("soloFrenchInput").value = text;
        translateSolo(text);
      } else if (target === "convo") {
        translateConvo(text);
      }
      return true;
    }

    if (!SpeechRec) {
      $("soloMicBtn").addEventListener("click", () => {
        $("soloFrenchInput").value = "";
        $("soloFrenchInput").focus();
        showSoloError("Astuce iPhone : utilise le micro du clavier iOS (0 Ko).");
      });
      $("convoMicBtn").addEventListener("click", () => {
        const typed = $("convoFrenchInput").value.trim();
        if (typed) {
          translateConvo(typed);
          return;
        }
        $("typeDrawer").classList.remove("hidden");
        $("convoFrenchInput").value = "";
        $("convoFrenchInput").focus();
        showConvoError("Astuce iPhone : utilise le micro du clavier iOS (0 Ko), puis appuie sur le bouton.");
      });
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = "fr-FR";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      gotFrResult = false;
      latestFrTranscript = "";
      submittedFrSession = false;
      if (activeFrTarget === "solo") {
        $("soloFrenchInput").value = "";
        $("soloMicBtn").classList.add("listening");
        $("soloMicLabel").textContent = "Écoute…";
      } else if (activeFrTarget === "convo") {
        $("convoFrenchInput").value = "";
        $("frenchFreshBadge").classList.add("hidden");
        $("frenchMainText").textContent = "🎙️ Parlez en français…";
        $("frenchMainText").className = "convo-text empty";
        $("frenchSubText").textContent = "";
        setConvoFrenchMicUi("recording", "● ENREGISTREMENT FR…");
      }
    };
    recognition.onend = () => {
      const target = activeFrTarget;
      const didSubmit = submitPendingFr(target);
      activeFrTarget = null;
      gotFrResult = false;
      latestFrTranscript = "";
      if (target === "solo") {
        $("soloMicBtn").classList.remove("listening");
        $("soloMicLabel").textContent = "Parler FR";
      } else if (target === "convo" && !didSubmit) {
        setConvoFrenchMicUi("idle");
      }
    };
    recognition.onerror = (e) => {
      const target = activeFrTarget;
      const errCode = (e && e.error) || "";
      // If we already captured words before stop/error, submit them instead of discarding!
      if (submitPendingFr(target)) {
        activeFrTarget = null;
        return;
      }
      resetMicUi();
      const hint =
        errCode === "not-allowed" || errCode === "service-not-allowed"
          ? "Micro bloqué ou dictée Safari indisponible — utilise ⌨️ + le micro du clavier iOS (0 Ko)."
          : errCode === "no-speech"
          ? "Aucune voix détectée — réessaie ou utilise ⌨️."
          : "Micro indisponible — utilise le micro du clavier iOS (0 Ko).";
      if (target === "solo") {
        showSoloError(hint);
        $("soloFrenchInput").focus();
      } else if (target === "convo") {
        showConvoError(hint);
        $("typeDrawer").classList.remove("hidden");
        $("convoFrenchInput").focus();
      }
    };
    recognition.onresult = (e) => {
      const target = activeFrTarget;
      if (!target) return;
      let full = "";
      let hasFinal = false;
      for (let i = 0; i < e.results.length; i++) {
        full += e.results[i][0].transcript;
        if (e.results[i].isFinal) hasFinal = true;
      }
      full = full.trim();
      if (!full) return;
      latestFrTranscript = full;
      if (target === "solo") {
        $("soloFrenchInput").value = full;
      } else if (target === "convo") {
        $("convoFrenchInput").value = full;
        $("frenchMainText").textContent = full;
        $("frenchMainText").className = "convo-text";
      }
      if (hasFinal) {
        submitPendingFr(target);
      }
    };

    function startFrMic(target) {
      unlockAudio();
      stopAllAudio();
      if (isRecordingDarija) stopDarijaRecording(true);
      if (convoResetTimer) {
        clearTimeout(convoResetTimer);
        convoResetTimer = null;
      }
      if (activeFrTarget === target) {
        // User tapped again to STOP -> immediately submit captured text if any, and stop mic!
        if (target === "convo") setConvoFrenchMicUi("sent", "✓ Arrêté · Envoi…");
        submitPendingFr(target);
        try {
          recognition.stop();
        } catch {
          if (!submittedFrSession) resetMicUi();
        }
        return;
      }
      // If user typed/dictated via iOS keyboard in Conversation drawer, tapping mic sends it right away!
      if (target === "convo" && !$("typeDrawer").classList.contains("hidden") && $("convoFrenchInput").value.trim()) {
        translateConvo($("convoFrenchInput").value.trim());
        return;
      }
      if (activeFrTarget) {
        try {
          recognition.abort ? recognition.abort() : recognition.stop();
        } catch {
          // ignore
        }
        resetMicUi();
      }
      // Always clear input before starting a fresh voice capture
      if (target === "solo") $("soloFrenchInput").value = "";
      if (target === "convo") $("convoFrenchInput").value = "";
      activeFrTarget = target;
      gotFrResult = false;
      latestFrTranscript = "";
      submittedFrSession = false;
      try {
        recognition.start();
      } catch {
        resetMicUi();
        const msg = "Micro occupé ou indisponible — réessaie ou utilise ⌨️.";
        if (target === "solo") showSoloError(msg);
        else showConvoError(msg);
      }
    }

    $("soloMicBtn").addEventListener("click", () => {
      showSoloError("");
      startFrMic("solo");
    });

    $("convoMicBtn").addEventListener("click", () => {
      showConvoError("");
      startFrMic("convo");
    });
  }

  // Top Mic in Conversation tab: Darija -> French (MediaRecorder -> /api/listen)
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
    const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
    for (const c of candidates) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
    }
    return "";
  }

  function setListenUi(state, text = "") {
    const btn = $("listenDarijaBtn");
    const svg = $("listenSvgMic");
    const ico = $("listenStateIco");
    const label = $("listenLabel");
    btn.classList.remove("recording", "sent");
    label.classList.remove("recording-txt", "sent-txt");

    if (state === "recording") {
      btn.classList.add("recording");
      btn.disabled = false;
      svg.classList.add("hidden");
      ico.classList.remove("hidden");
      ico.textContent = "⏹";
      label.classList.add("recording-txt");
      label.textContent = text || "● KAY-SEJJEL… (Stop)";
    } else if (state === "processing") {
      btn.classList.add("sent");
      btn.disabled = true;
      svg.classList.add("hidden");
      ico.classList.remove("hidden");
      ico.textContent = "✓";
      label.classList.add("sent-txt");
      label.textContent = text || "✓ Sift · Traduction…";
    } else {
      btn.disabled = false;
      svg.classList.remove("hidden");
      ico.classList.add("hidden");
      label.textContent = "Dghet bach thder";
    }
  }

  function releaseActiveStream() {
    if (activeStream) {
      activeStream.getTracks().forEach((t) => t.stop());
      activeStream = null;
    }
  }

  function stopDarijaRecording(discard = false) {
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (discard && mediaRecorder) {
      mediaRecorder.onstop = null;
      mediaRecorder.ondataavailable = null;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      try {
        mediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    if (discard) {
      releaseActiveStream();
      setListenUi("idle");
    }
    isRecordingDarija = false;
    isStartingDarija = false;
  }

  async function toggleDarijaListener() {
    unlockAudio();
    showConvoError("");
    if (isStartingDarija) return;
    if (isRecordingDarija) {
      setListenUi("processing", "✓ Sift · Envoi…");
      stopDarijaRecording(false);
      return;
    }
    stopAllAudio();
    if (activeFrTarget && recognition) {
      try {
        recognition.abort ? recognition.abort() : recognition.stop();
      } catch {
        // ignore
      }
    }
    if (!navigator.onLine) {
      showConvoError("Connexion requise pour écouter un local en direct.");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      showConvoError("Enregistrement audio non supporté sur ce navigateur.");
      return;
    }

    isStartingDarija = true;
    try {
      activeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickRecorderMime();
      recordedChunks = [];

      // Try low bitrate first; fall back cleanly if iOS Safari rejects audioBitsPerSecond
      try {
        const opts = { audioBitsPerSecond: 24000 };
        if (mime) opts.mimeType = mime;
        mediaRecorder = new MediaRecorder(activeStream, opts);
      } catch {
        mediaRecorder = mime ? new MediaRecorder(activeStream, { mimeType: mime }) : new MediaRecorder(activeStream);
      }

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };
      mediaRecorder.onerror = () => {
        stopDarijaRecording(true);
        showConvoError("Enregistrement interrompu. Réessaie.");
      };
      mediaRecorder.onstop = async () => {
        releaseActiveStream();
        const blob = new Blob(recordedChunks, { type: (mediaRecorder && mediaRecorder.mimeType) || mime || "audio/mp4" });
        if (blob.size < 150) {
          setListenUi("idle");
          showConvoError("Audio trop court — appuie, laisse parler, puis appuie encore pour envoyer.");
          return;
        }
        const kb = Math.max(1, Math.round(blob.size / 1024));
        setListenUi("processing", `✓ Sift (${kb} Ko)…`);

        // Immediately clear old French text and show waiting clock on YOUR side!
        $("frenchMainText").textContent = "";
        $("frenchSubText").textContent = "";
        $("frenchFreshBadge").classList.add("hidden");
        $("frenchWaiting").classList.remove("hidden");
        $("convoStatusTag").textContent = `Traduction (${kb} Ko)…`;
        $("darijaEchoFr").classList.add("hidden");
        $("darijaMainText").textContent = "🎙️ Audio envoyé…";
        $("darijaMainText").className = "convo-text empty";
        $("darijaSubText").textContent = "";

        try {
          const b64 = await blobToBase64(blob);
          const resp = await fetch("./api/listen", {
            method: "POST",
            headers: apiHeaders(),
            body: JSON.stringify({ audio_base64: b64, format: detectAudioFormat(blob.type) })
          });
          if (resp.status === 401) {
            openSettings();
            throw new Error("Code PIN requis ou incorrect (⚙️).");
          }
          const data = await resp.json();
          if (!resp.ok) throw new Error(data.error || "Erreur d'écoute Darija.");

          convoDarija = {
            darija_latin: data.darija_latin || "",
            phonetic_fr: data.darija_latin || "",
            darija_arabic: data.darija_arabic || ""
          };
          renderConvoDarija(false);
          renderConvoFrench(data.french || "—", data.note_fr || "", `🇲🇦 → 🇫🇷 · ${kb} Ko`, true);
        } catch (err) {
          $("frenchWaiting").classList.add("hidden");
          showConvoError(err.message || "Erreur réseau.");
          $("convoStatusTag").textContent = "";
        } finally {
          setTimeout(() => {
            if (!isRecordingDarija) setListenUi("idle");
          }, 700);
        }
      };

      // Emit chunks every 250ms so iOS Safari never drops short recordings
      mediaRecorder.start(250);
      isStartingDarija = false;
      isRecordingDarija = true;
      recordSeconds = 0;
      setListenUi("recording", "● KAY-SEJJEL · 0s");
      recordTimer = setInterval(() => {
        recordSeconds += 1;
        setListenUi("recording", `● KAY-SEJJEL · ${recordSeconds}s`);
        if (recordSeconds >= 12) stopDarijaRecording(false);
      }, 1000);
    } catch {
      isStartingDarija = false;
      isRecordingDarija = false;
      releaseActiveStream();
      setListenUi("idle");
      showConvoError("Micro refusé ou indisponible. Autorise le micro dans Safari.");
    }
  }

  // =========================================================================
  // TAB 3: PHRASEBOOK (Grouped by Context/Category)
  // =========================================================================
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
          <button type="button" class="btn btn-ghost btn-slow">50% Lent</button>
          <button type="button" class="btn btn-play btn-norm">▶ 100%</button>
          <button type="button" class="btn btn-ghost btn-big" style="flex:0 0 auto;">📱</button>
        </div>
      `;
      card.querySelector(".phrase-fr").textContent = p.french;
      card.querySelector(".phrase-phon").textContent = p.phonetic_fr;
      card.querySelector(".phrase-ar").textContent = p.darija_arabic;
      card.querySelector(".phrase-note").textContent = p.note_fr || "";

      card.querySelector(".btn-slow").addEventListener("click", () => {
        unlockAudio();
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 0.5 }).catch(() => {});
      });
      card.querySelector(".btn-norm").addEventListener("click", () => {
        unlockAudio();
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 1.0 }).catch(() => {});
      });
      card.querySelector(".btn-big").addEventListener("click", () => openShowModal(p));
      return card;
    }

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
    stopAllAudio();
    currentModalPhrase = p;
    const cat = phrasesData.categories.find((c) => c.id === p.cat);
    $("modalCat").textContent = cat ? `${cat.emoji} ${cat.label}` : "Essaouira";
    $("modalArabic").textContent = p.darija_arabic;
    $("modalPhonetic").textContent = p.phonetic_fr;
    $("modalFrench").textContent = p.french;
    $("modalNote").textContent = p.note_fr || "";
    $("showModalCard").classList.remove("flipped");
    $("showModal").classList.remove("hidden");
    updateAudioButtonsUi();
  }

  // =========================================================================
  // TAB 4: DUOLINGO-STYLE GAME
  // =========================================================================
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
    if (!pool.length) pool = phrasesData.phrases;

    const chosen = shuffle(pool).slice(0, Math.min(5, pool.length));
    const types = ["fr_to_da", "audio_to_fr", "builder", "fr_to_da", "audio_to_fr"];
    gameState = {
      questions: chosen.map((phrase, idx) => ({
        phrase,
        type: phrase.words && phrase.words.length >= 2 ? types[idx % types.length] : "fr_to_da"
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

    $("gameProgressBar").style.width = `${(gameState.index / gameState.questions.length) * 100}%`;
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
      const cleanPhon = (q.phrase.phonetic_fr || "").replace(/[?!\s]+$/, "");
      $("gamePrompt").textContent = `Que signifie « ${cleanPhon} » ?`;
      $("gameAudioBtn").classList.remove("hidden");
      $("gameAudioBtn").textContent = "🔊 Écouter la phrase";
      $("gameAudioBtn").onclick = () => {
        unlockAudio();
        playDarijaAudio({ phraseId: q.phrase.id, arabicText: q.phrase.darija_arabic, rate: 0.9, target: "game" }).catch(() => {});
      };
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
        const spanLat = document.createElement("span");
        spanLat.textContent = c.phonetic_fr;
        const bdiAr = document.createElement("bdi");
        bdiAr.textContent = c.darija_arabic;
        bdiAr.style.opacity = "0.75";
        btn.append(spanLat, " · ", bdiAr);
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
      finalizeAnswer(attempt === phrase.words.join(" "), phrase);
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
    if (!Array.isArray(stats.mastered)) stats.mastered = [];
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
    unlockAudio();
    playDarijaAudio({ phraseId: phrase.id, arabicText: phrase.darija_arabic, rate: 0.9, target: "game" }).catch(() => {});
  }

  function nextQuestion() {
    if (gameState.hearts <= 0 || gameState.index + 1 >= gameState.questions.length) {
      const stats = loadGameStats();
      const total = gameState.questions.length;
      if (gameState.hearts > 0 && gameState.correctCount >= Math.ceil(total * 0.6)) {
        stats.streak = (stats.streak || 0) + 1;
      }
      saveGameStats(stats);

      $("gameProgressBar").style.width = "100%";
      $("gamePlay").classList.add("hidden");
      $("gameSummary").classList.remove("hidden");
      if (gameState.hearts <= 0) {
        $("summaryTitle").textContent = "💔 Plus de cœurs !";
      } else if (gameState.correctCount >= Math.ceil(total * 0.8)) {
        $("summaryTitle").textContent = "🎉 Prêt pour Essaouira !";
      } else if (gameState.correctCount >= Math.ceil(total * 0.5)) {
        $("summaryTitle").textContent = "👏 Bien joué !";
      } else {
        $("summaryTitle").textContent = "💪 Continue de t'entraîner !";
      }
      $("summaryText").textContent = `Score : ${gameState.correctCount} / ${total} (+${gameState.correctCount * 10} XP).`;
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
      box.textContent = "Mode hors-ligne actif. Le guide 'Sur place' et le Jeu fonctionnent sans data.";
      return;
    }
    try {
      const r = await fetch("./api/health");
      const h = await r.json();
      box.innerHTML = [
        `Serveur : <strong>OK</strong>`,
        `OpenRouter : <strong>${h.hasOpenRouter ? "✅ Prêt" : "⚠️ Clé manquante"}</strong>`,
        `ElevenLabs : <strong>${h.hasElevenLabs ? "✅ Prêt" : "⚠️ Clé manquante"}</strong>`,
        `Audio hors-ligne : <strong>${h.bundledAudioCount} / ${phrasesData.phrases.length} MP3</strong>`
      ].join("<br>");
    } catch {
      box.textContent = "Serveur inaccessible (mode hors-ligne).";
    }
  }

  async function updateOfflineBadge() {
    const badge = $("offlineBadge");
    if (!navigator.onLine) {
      badge.textContent = "Hors-ligne";
      badge.className = "offline-pill offline";
      return;
    }
    try {
      if ("caches" in window) {
        const cache = await caches.open(SW_CACHE_NAME);
        const keys = await cache.keys();
        const mp3Count = keys.filter((k) => k.url.endsWith(".mp3")).length;
        if (keys.length >= 5) {
          badge.textContent = mp3Count > 0 ? `✓ ${mp3Count} MP3` : "✓ En cache";
          badge.className = "offline-pill ready";
          return;
        }
      }
    } catch {
      // ignore
    }
    badge.textContent = "En ligne";
    badge.className = "offline-pill";
  }

  async function initServiceWorker() {
    if ("serviceWorker" in navigator) {
      try {
        await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      } catch {
        // ignore
      }
    }
    setTimeout(updateOfflineBadge, 800);
    window.addEventListener("online", updateOfflineBadge);
    window.addEventListener("offline", updateOfflineBadge);
  }

  // --- Bootstrap ---
  async function init() {
    initTabs();
    initFrenchSpeech();
    applyTheme(localStorage.getItem(LS_THEME) || "mogador");
    renderHistory();
    renderGameStats();

    // Tab 1: Solo Translator controls
    $("modeMeBtn").addEventListener("click", () => setSoloMode("me"));
    $("modeLocalBtn").addEventListener("click", () => setSoloMode("local"));
    $("soloTranslateBtn").addEventListener("click", () => translateSolo());
    $("soloFrenchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        translateSolo();
      }
    });
    $("soloClearBtn").addEventListener("click", () => {
      $("soloFrenchInput").value = "";
      $("soloFrenchInput").focus();
      showSoloError("");
    });
    $("soloPlayBtn").addEventListener("click", playSoloResult);
    $("soloLoopBtn").addEventListener("click", () => {
      soloLoopEnabled = !soloLoopEnabled;
      if (!soloLoopEnabled) cancelLoopTimer();
      updateAudioButtonsUi();
    });
    $("soloFlipBtn").addEventListener("click", () => $("soloResultCard").classList.toggle("flipped"));
    document.querySelectorAll("#soloSpeedPills .speed-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        soloRate = Number(btn.dataset.rate) || 1.0;
        if (activeAudioTarget === "solo") {
          activeAudioRate = soloRate;
          audioEl.playbackRate = soloRate;
        }
        updateAudioButtonsUi();
      });
    });
    $("clearHistoryBtn").addEventListener("click", () => {
      localStorage.removeItem(LS_HISTORY);
      renderHistory();
    });

    // Tab 2: Conversation controls
    $("listenDarijaBtn").addEventListener("click", toggleDarijaListener);
    $("faceToggleBtn").addEventListener("click", () => {
      faceToFace = !faceToFace;
      $("convoShell").classList.toggle("face-to-face", faceToFace);
      $("faceToggleBtn").classList.toggle("active", faceToFace);
      if ($("convoModeTitle")) $("convoModeTitle").textContent = faceToFace ? "Face-à-face" : "Solo";
      convoRate = faceToFace ? 1.0 : 0.8;
      updateSpeedPillsUi();
    });
    $("speedToggleBtn").addEventListener("click", () => {
      const idx = SPEED_STEPS.findIndex((r) => Math.abs(r - convoRate) < 0.02);
      convoRate = SPEED_STEPS[(idx + 1) % SPEED_STEPS.length];
      if (activeAudioTarget === "convo") {
        activeAudioRate = convoRate;
        audioEl.playbackRate = convoRate;
      }
      updateSpeedPillsUi();
    });
    $("boostToggleBtn").addEventListener("click", () => {
      audioBoostEnabled = !audioBoostEnabled;
      $("boostToggleBtn").classList.toggle("active", audioBoostEnabled);
      $("boostToggleBtn").textContent = audioBoostEnabled ? "🔊+" : "🔊";
      unlockAudio();
    });
    $("scriptToggleBtn").addEventListener("click", () => {
      scriptMode = scriptMode === "latin" ? "arabic" : "latin";
      $("scriptToggleBtn").textContent = scriptMode === "latin" ? "abc" : "عربي";
      renderConvoDarija();
    });
    $("playDarijaPaneBtn").addEventListener("click", () => {
      unlockAudio();
      if (convoDarija) {
        playDarijaAudio({
          phraseId: convoDarija.id || null,
          arabicText: convoDarija.darija_arabic || "",
          rate: convoRate,
          target: "convo"
        }).catch((err) => showConvoError(err.message));
      }
    });
    $("typeToggleBtn").addEventListener("click", () => {
      $("typeDrawer").classList.toggle("hidden");
      $("typeToggleBtn").classList.toggle("active", !$("typeDrawer").classList.contains("hidden"));
      if (!$("typeDrawer").classList.contains("hidden")) $("convoFrenchInput").focus();
    });
    $("convoTranslateBtn").addEventListener("click", () => translateConvo());
    $("convoFrenchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        translateConvo();
      }
    });

    // Tab 3: Phrasebook & modal
    $("phraseSearch").addEventListener("input", renderPhrases);
    $("modalCloseBtn").addEventListener("click", () => {
      stopAllAudio();
      $("showModal").classList.add("hidden");
    });
    $("modalFlipBtn").addEventListener("click", () => $("showModalCard").classList.toggle("flipped"));
    $("showModal").addEventListener("click", (e) => {
      if (e.target === $("showModal")) {
        stopAllAudio();
        $("showModal").classList.add("hidden");
      }
    });
    document.querySelectorAll("#modalSpeedPills .speed-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        modalRate = Number(btn.dataset.rate) || 1.0;
        if (activeAudioTarget === "modal") {
          activeAudioRate = modalRate;
          audioEl.playbackRate = modalRate;
        }
        updateAudioButtonsUi();
      });
    });
    $("modalPlayNormalBtn").addEventListener("click", () => {
      unlockAudio();
      if (!currentModalPhrase) return;
      if (activeAudioTarget === "modal" && (activeBufferSource || !audioEl.paused || loopDelayTimer)) {
        cancelLoopTimer();
        stopBufferSource();
        audioEl.pause();
        updateAudioButtonsUi();
        return;
      }
      if (activeAudioTarget === "modal" && audioEl.paused && audioEl.currentTime > 0 && !audioEl.ended) {
        audioEl.playbackRate = modalRate;
        audioEl.play().catch(() => {});
        return;
      }
      playDarijaAudio({ phraseId: currentModalPhrase.id, arabicText: currentModalPhrase.darija_arabic, rate: modalRate, target: "modal" }).catch(() => {});
    });
    $("modalLoopBtn").addEventListener("click", () => {
      modalLoopEnabled = !modalLoopEnabled;
      if (!modalLoopEnabled) cancelLoopTimer();
      updateAudioButtonsUi();
    });

    // Tab 4: Game
    $("startGameBtn").addEventListener("click", startGame);
    $("gameNextBtn").addEventListener("click", nextQuestion);
    $("playAgainBtn").addEventListener("click", startGame);
    $("backGameHomeBtn").addEventListener("click", () => {
      $("gameSummary").classList.add("hidden");
      $("gameHome").classList.remove("hidden");
    });

    // Settings & theme picker
    document.querySelectorAll(".settings-trigger").forEach((b) => b.addEventListener("click", openSettings));
    $("settingsCloseBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
    $("settingsModal").addEventListener("click", (e) => {
      if (e.target === $("settingsModal")) $("settingsModal").classList.add("hidden");
    });
    document.querySelectorAll(".theme-opt").forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
    });
    $("savePinBtn").addEventListener("click", () => {
      localStorage.setItem(LS_PIN, $("pinInput").value.trim());
      $("settingsModal").classList.add("hidden");
      showSoloError("");
      showConvoError("");
    });
    $("precacheBtn").addEventListener("click", async () => {
      const btn = $("precacheBtn");
      btn.disabled = true;
      btn.textContent = "Mise en cache…";
      try {
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg) await reg.update();
        }
        if ("caches" in window && phrasesData.phrases.length) {
          const cache = await caches.open(SW_CACHE_NAME);
          let ok = 0;
          await Promise.allSettled(
            phrasesData.phrases.map(async (p) => {
              const url = `./audio/${p.id}.mp3`;
              const existing = await cache.match(url);
              if (existing) {
                ok += 1;
                return;
              }
              const r = await fetch(url);
              if (r.ok) {
                await cache.put(url, r);
                ok += 1;
              }
            })
          );
          btn.textContent = `✓ ${ok}/${phrasesData.phrases.length} MP3 à jour`;
        } else {
          btn.textContent = "✓ Cache vérifié";
        }
      } catch {
        btn.textContent = "⚠️ Hors-ligne";
      } finally {
        await updateOfflineBadge();
        await refreshServerStatus();
        setTimeout(() => {
          btn.disabled = false;
          btn.textContent = "Recharger le cache hors-ligne";
        }, 2500);
      }
    });

    // Load phrases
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
