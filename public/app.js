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
  let soloMode = "me"; // "me" (75%) | "local" (100%)
  let soloRate = 0.75;
  let soloResult = null;
  let modalRate = 1.0;

  // Conversation state (Tab 2)
  const SPEED_STEPS = [1.0, 0.75, 0.5, 0.33];
  let faceToFace = true;
  let scriptMode = "latin"; // "latin" (abc) | "arabic" (عربي)
  let convoRate = 1.0;
  let convoDarija = null;

  let currentModalPhrase = null;
  let audioEl = new Audio();
  audioEl.crossOrigin = "anonymous";
  let activeObjectUrl = null;
  let activeAudioTarget = null; // "solo" | "modal" | "convo" | "other"
  let activeAudioRate = 1.0;
  let soloLoopEnabled = false;
  let modalLoopEnabled = false;
  let loopDelayTimer = null;
  const LOOP_DELAY_MS = 3500;

  // Web Audio Volume Boost (makes Moroccan Darija ~2.2x louder on iPhone SE without distortion)
  let audioCtx = null;
  let gainNode = null;
  let audioBoostEnabled = true;

  function ensureAudioBoost() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) {
        audioCtx = new AC();
        const src = audioCtx.createMediaElementSource(audioEl);
        gainNode = audioCtx.createGain();
        const comp = audioCtx.createDynamicsCompressor();
        comp.threshold.value = -10;
        comp.knee.value = 12;
        comp.ratio.value = 8;
        comp.attack.value = 0.003;
        comp.release.value = 0.15;
        gainNode.gain.value = audioBoostEnabled ? 2.2 : 1.0;
        src.connect(gainNode);
        gainNode.connect(comp);
        comp.connect(audioCtx.destination);
      }
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
      if (gainNode) {
        gainNode.gain.value = audioBoostEnabled ? 2.2 : 1.0;
      }
    } catch {
      // Fallback gracefully to native audio volume 1.0
    }
  }

  // French voice recognition (shared cleanly between Tab 1 and Tab 2)
  let recognition = null;
  let activeFrTarget = null; // "solo" | "convo" | null

  // Darija MediaRecorder listener (Tab 2)
  let mediaRecorder = null;
  let recordedChunks = [];
  let isRecordingDarija = false;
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
    audioEl.pause();
    audioEl.currentTime = 0;
    activeAudioTarget = null;
    updateAudioButtonsUi();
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
    const isPlaying = !audioEl.paused && !audioEl.ended;
    const isPausedMid = audioEl.paused && audioEl.currentTime > 0 && !audioEl.ended;

    // Solo button
    const soloText = $("soloPlayText");
    if (soloText) {
      if (activeAudioTarget === "solo" && isPlaying) {
        soloText.textContent = `Pause (${ratePct(soloRate)})`;
        $("soloPlayBtn").firstChild.textContent = "⏸ ";
      } else if (activeAudioTarget === "solo" && loopDelayTimer) {
        soloText.textContent = "Répète… (3,5s) · Pause";
        $("soloPlayBtn").firstChild.textContent = "⏸ ";
      } else if (activeAudioTarget === "solo" && isPausedMid) {
        soloText.textContent = "Reprendre";
        $("soloPlayBtn").firstChild.textContent = "▶ ";
      } else {
        soloText.textContent = `Écouter (${ratePct(soloRate)})`;
        $("soloPlayBtn").firstChild.textContent = "▶ ";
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

    $("soloLoopBtn")?.classList.toggle("active", soloLoopEnabled);
    $("modalLoopBtn")?.classList.toggle("active", modalLoopEnabled);
    updateSpeedPillsUi();
  }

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
        audioEl.play().catch(() => {});
      }, LOOP_DELAY_MS);
    }
    updateAudioButtonsUi();
  });

  function playBlob(blob, rate = 1.0, target = "other") {
    ensureAudioBoost();
    cancelLoopTimer();
    if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = URL.createObjectURL(blob);
    activeAudioTarget = target;
    activeAudioRate = rate;
    audioEl.pause();
    audioEl.src = activeObjectUrl;
    audioEl.volume = 1.0;
    audioEl.preservesPitch = true;
    audioEl.webkitPreservesPitch = true;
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
      throw new Error("Hors-ligne : utilise l'onglet « Sur place » (43 phrases).");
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
    soloRate = soloMode === "me" ? 0.75 : 1.0;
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
    if (!soloResult) return;

    // If currently playing or waiting in loop gap -> Pause!
    if (activeAudioTarget === "solo" && (!audioEl.paused || loopDelayTimer)) {
      cancelLoopTimer();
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

    if (!convoDarija) {
      mainEl.textContent = "Salam ! Appuie sur le micro…";
      mainEl.className = "convo-text empty";
      subEl.textContent = "";
      playBtn.classList.add("hidden");
      return;
    }

    playBtn.classList.remove("hidden");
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
    ensureAudioBoost();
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
      playDarijaAudio({ phraseId: data.id || null, arabicText: data.darija_arabic, rate: convoRate, target: "convo" }).catch(() => {});
    } catch (err) {
      $("darijaWaiting").classList.add("hidden");
      showConvoError(err.message || "Erreur réseau.");
      $("convoStatusTag").textContent = "";
    } finally {
      $("convoTranslateBtn").disabled = false;
      setTimeout(() => setConvoFrenchMicUi("idle"), 900);
    }
  }

  // Shared French Web Speech Recognition for both Solo & Conversation tabs
  function initFrenchSpeech() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

    function resetMicUi() {
      activeFrTarget = null;
      $("soloMicBtn").classList.remove("listening");
      $("soloMicLabel").textContent = "Parler FR";
      setConvoFrenchMicUi("idle");
    }

    if (!SpeechRec) {
      $("soloMicBtn").addEventListener("click", () => {
        $("soloFrenchInput").focus();
        showSoloError("Astuce iPhone : utilise le micro du clavier iOS (0 Ko).");
      });
      $("convoMicBtn").addEventListener("click", () => {
        $("typeDrawer").classList.remove("hidden");
        $("convoFrenchInput").focus();
        showConvoError("Astuce iPhone : utilise le micro du clavier iOS (0 Ko).");
      });
      return;
    }

    recognition = new SpeechRec();
    recognition.lang = "fr-FR";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (activeFrTarget === "solo") {
        $("soloMicBtn").classList.add("listening");
        $("soloMicLabel").textContent = "Écoute…";
      } else if (activeFrTarget === "convo") {
        setConvoFrenchMicUi("recording", "● ENREGISTREMENT FR…");
      }
    };
    recognition.onend = () => {
      if (activeFrTarget === "solo") {
        $("soloMicBtn").classList.remove("listening");
        $("soloMicLabel").textContent = "Parler FR";
      } else if (activeFrTarget === "convo" && $("convoMicBtn").classList.contains("recording")) {
        setConvoFrenchMicUi("idle");
      }
      activeFrTarget = null;
    };
    recognition.onerror = () => {
      const target = activeFrTarget;
      resetMicUi();
      if (target === "solo") $("soloFrenchInput").focus();
      if (target === "convo") {
        $("typeDrawer").classList.remove("hidden");
        $("convoFrenchInput").focus();
      }
    };
    recognition.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript || "";
      const target = activeFrTarget;
      if (!transcript) return;
      if (target === "solo") {
        $("soloFrenchInput").value = transcript;
        translateSolo(transcript);
      } else if (target === "convo") {
        $("convoFrenchInput").value = transcript;
        translateConvo(transcript);
      }
    };

    $("soloMicBtn").addEventListener("click", () => {
      ensureAudioBoost();
      showSoloError("");
      if (activeFrTarget) {
        recognition.stop();
      } else {
        activeFrTarget = "solo";
        recognition.start();
      }
    });

    $("convoMicBtn").addEventListener("click", () => {
      ensureAudioBoost();
      showConvoError("");
      if (activeFrTarget === "convo") {
        setConvoFrenchMicUi("sent", "✓ Arrêté · Envoi…");
        recognition.stop();
      } else {
        activeFrTarget = "convo";
        recognition.start();
      }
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

  function stopDarijaRecording() {
    if (recordTimer) {
      clearInterval(recordTimer);
      recordTimer = null;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      try {
        mediaRecorder.requestData();
      } catch {
        // ignore if unsupported
      }
      mediaRecorder.stop();
    }
    isRecordingDarija = false;
  }

  async function toggleDarijaListener() {
    ensureAudioBoost();
    showConvoError("");
    if (isRecordingDarija) {
      setListenUi("processing", "✓ Sift · Envoi…");
      stopDarijaRecording();
      return;
    }
    if (!navigator.onLine) {
      showConvoError("Connexion requise pour écouter un local en direct.");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      showConvoError("Enregistrement audio non supporté sur ce navigateur.");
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
          setTimeout(() => setListenUi("idle"), 700);
        }
      };

      // Emit chunks every 250ms so iOS Safari never drops short recordings
      mediaRecorder.start(250);
      isRecordingDarija = true;
      recordSeconds = 0;
      setListenUi("recording", "● KAY-SEJJEL · 0s (Stop)");
      recordTimer = setInterval(() => {
        recordSeconds += 1;
        setListenUi("recording", `● KAY-SEJJEL · ${recordSeconds}s (Stop)`);
        if (recordSeconds >= 12) stopDarijaRecording();
      }, 1000);
    } catch {
      setListenUi("idle");
      showConvoError("Micro refusé. Autorise le micro dans Safari.");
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

      card.querySelector(".btn-slow").addEventListener("click", () =>
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 0.5 }).catch(() => {})
      );
      card.querySelector(".btn-norm").addEventListener("click", () =>
        playDarijaAudio({ phraseId: p.id, arabicText: p.darija_arabic, rate: 1.0 }).catch(() => {})
      );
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
    if (pool.length < 4) pool = phrasesData.phrases;

    const chosen = shuffle(pool).slice(0, 5);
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
      $("summaryTitle").textContent = gameState.correctCount >= 4 ? "🎉 Prêt pour Essaouira !" : "👏 Bien joué !";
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
        const cache = await caches.open("darija-essaouira-v8");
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
      convoRate = faceToFace ? 1.0 : 0.75;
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
      ensureAudioBoost();
    });
    $("scriptToggleBtn").addEventListener("click", () => {
      scriptMode = scriptMode === "latin" ? "arabic" : "latin";
      $("scriptToggleBtn").textContent = scriptMode === "latin" ? "abc" : "عربي";
      renderConvoDarija();
    });
    $("playDarijaPaneBtn").addEventListener("click", () => {
      if (convoDarija) {
        playDarijaAudio({
          phraseId: convoDarija.id || null,
          arabicText: convoDarija.darija_arabic || "",
          rate: convoRate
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
      if (!currentModalPhrase) return;
      if (activeAudioTarget === "modal" && (!audioEl.paused || loopDelayTimer)) {
        cancelLoopTimer();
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
      if ("serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
      await updateOfflineBadge();
      await refreshServerStatus();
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
