import {
  DEFAULT_SERVER_ORIGIN,
  DEFAULT_SETTINGS,
  PROVIDER_DEFAULT_MODELS,
  formatProviderName,
  getServerBaseUrl,
  inferProviderFromKey,
  normalizeApiKey,
  resolveActiveBackend,
  saveSettings,
  state,
} from "./src/state.js";
import {
  analyzeProviderKey,
  callLocalApi,
  callOnlineApi,
  checkServerConnection,
  fetchLocalModels,
  shutdownServer,
} from "./src/api.js";
import {
  createStreamingTtsSession,
  isSpeechRecognitionSupported,
  stopCurrentSpeech,
  syncSpeechRecognition,
} from "./src/speech.js";

const SEND_ICON_SVG = `
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <line x1="22" y1="2" x2="11" y2="13"></line>
    <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
  </svg>`;

const STOP_ICON_SVG = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="5" y="5" width="14" height="14" rx="2.5"></rect>
  </svg>`;

// DOM elements
const els = {
  settingsBtn: document.getElementById("settings-btn"),
  settingsBackdrop: document.getElementById("settings-backdrop"),
  closeSettingsBtn: document.getElementById("close-settings-btn"),
  saveSettingsBtn: document.getElementById("save-settings-btn"),
  clearChatBtn: document.getElementById("clear-chat-btn"),
  routingMode: document.getElementById("routing-mode"),
  routingSummary: document.getElementById("routing-summary"),
  onlineProvider: document.getElementById("online-provider"),
  onlineModel: document.getElementById("online-model"),
  onlineModelList: document.getElementById("online-model-list"),
  onlineApiKey: document.getElementById("online-api-key"),
  keyAnalysisStatus: document.getElementById("key-analysis-status"),
  toggleKeyVis: document.getElementById("toggle-key-vis"),
  customUrlGroup: document.getElementById("custom-url-group"),
  onlineBaseUrl: document.getElementById("online-base-url"),
  localEndpoint: document.getElementById("local-endpoint"),
  localModel: document.getElementById("local-model"),
  wakeWordInput: document.getElementById("wake-word-input"),
  wakeWordToggle: document.getElementById("wake-word-toggle"),
  ttsToggle: document.getElementById("tts-toggle"),
  elevenLabsApiKey: document.getElementById("elevenlabs-api-key"),
  toggleElKeyVis: document.getElementById("toggle-el-key-vis"),
  elevenLabsVoiceId: document.getElementById("elevenlabs-voice-id"),
  serverStatusText: document.getElementById("server-status-text"),
  serverActionBtn: document.getElementById("server-action-btn"),
  stopServerBtn: document.getElementById("stop-server-btn"),
  chatStage: document.getElementById("chat-stage"),
  modelSwitcherBtn: document.getElementById("model-switcher-btn"),
  modelMenu: document.getElementById("model-menu"),
  backendDot: document.getElementById("backend-dot"),
  backendLabel: document.getElementById("backend-label"),
  activeModelName: document.getElementById("active-model-name"),
  wakeDot: document.getElementById("wake-dot"),
  wakeStatusText: document.getElementById("wake-status-text"),
  promptForm: document.getElementById("prompt-form"),
  promptInput: document.getElementById("prompt-input"),
  sendBtn: document.getElementById("send-btn"),
  micBtn: document.getElementById("mic-btn"),
};

function updateDashboardMeta() {
  const active = resolveActiveBackend();
  const isOnline = active.type === "online";

  els.backendDot.classList.toggle("online", isOnline);
  els.backendLabel.textContent = isOnline
    ? `Online (${formatProviderName(active.provider)})`
    : "Local";
  els.activeModelName.textContent = active.model;

  if (els.routingSummary) {
    if (state.settings.routingMode === "online" && !active.hasKey) {
      els.routingSummary.textContent = "No online API key configured — falling back to Local.";
    } else if (isOnline) {
      els.routingSummary.textContent = `Active: Online (${formatProviderName(active.provider)}) using configured API key.`;
    } else {
      els.routingSummary.textContent = "Active: Local API (no online API key configured).";
    }
  }

  updateWakeIndicator();
}

function updateWakeIndicator() {
  const s = state.settings;
  els.wakeDot.classList.remove("armed", "triggered");

  const isListening = state.isDictating || state.wakeActiveCapture;
  els.micBtn.classList.toggle("listening", isListening);
  els.micBtn.setAttribute("aria-pressed", String(state.isDictating));

  if (isListening) {
    els.wakeDot.classList.add("triggered");
    els.wakeStatusText.textContent = "Listening...";
    return;
  }

  if (s.wakeWordEnabled) {
    if (!isSpeechRecognitionSupported()) {
      els.wakeStatusText.textContent = "Speech API unavailable";
      return;
    }
    els.wakeDot.classList.add("armed");
    els.wakeStatusText.textContent = `Say "${s.wakeWord || "hey nova"}"`;
  } else {
    els.wakeStatusText.textContent = "Wake word off";
  }
}

function renderDetectedModelList(models) {
  if (!els.onlineModelList) return;
  els.onlineModelList.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m;
    els.onlineModelList.appendChild(opt);
  }
}

function syncSettingsUI() {
  const s = state.settings;
  const hasKey = Boolean(s.onlineApiKey && s.onlineApiKey.trim().length > 0);
  els.routingMode.value = s.routingMode;
  els.onlineProvider.value = s.onlineProvider;
  els.onlineModel.value = hasKey ? s.onlineModel : "";
  els.onlineApiKey.value = s.onlineApiKey;
  els.onlineBaseUrl.value = s.onlineBaseUrl;
  els.localEndpoint.value = s.localEndpoint;
  els.localModel.value = s.localModel;
  els.wakeWordInput.value = s.wakeWord;
  els.wakeWordToggle.checked = s.wakeWordEnabled;
  els.ttsToggle.checked = s.ttsEnabled;
  els.elevenLabsApiKey.value = s.elevenLabsApiKey;
  els.elevenLabsVoiceId.value = s.elevenLabsVoiceId;
  els.customUrlGroup.classList.toggle("hidden", s.onlineProvider !== "custom");
  renderDetectedModelList(state.settings.providerConfigs?.[s.onlineProvider]?.detectedModels || []);
}

function readSettingsFromUI() {
  state.settings.routingMode = els.routingMode.value;
  state.settings.onlineProvider = els.onlineProvider.value;
  state.settings.onlineApiKey = normalizeApiKey(els.onlineApiKey.value);
  state.settings.onlineModel = state.settings.onlineApiKey ? els.onlineModel.value.trim() : "";
  state.settings.onlineBaseUrl = els.onlineBaseUrl.value.trim();
  state.settings.providerConfigs = state.settings.providerConfigs || {};
  const existingCfg = state.settings.providerConfigs[state.settings.onlineProvider] || {};
  state.settings.providerConfigs[state.settings.onlineProvider] = {
    ...existingCfg,
    key: state.settings.onlineApiKey,
    model: state.settings.onlineModel,
    baseUrl: state.settings.onlineBaseUrl,
  };
  state.settings.localEndpoint = els.localEndpoint.value.trim() || DEFAULT_SETTINGS.localEndpoint;
  state.settings.localModel = els.localModel.value.trim() || DEFAULT_SETTINGS.localModel;
  state.settings.wakeWord = (els.wakeWordInput.value.trim() || "hey nova").toLowerCase();
  state.settings.wakeWordEnabled = els.wakeWordToggle.checked;
  state.settings.ttsEnabled = els.ttsToggle.checked;
  state.settings.elevenLabsApiKey = els.elevenLabsApiKey.value.trim();
  state.settings.elevenLabsVoiceId = els.elevenLabsVoiceId.value.trim() || DEFAULT_SETTINGS.elevenLabsVoiceId;
  saveSettings();
  updateDashboardMeta();
}

function refreshSpeechRecognition() {
  syncSpeechRecognition({
    onTranscript: (text) => {
      els.promptInput.value = text;
      autoResizeTextarea();
    },
    onSend: (text) => sendMessage(text),
    onStateChange: updateWakeIndicator,
  });
}

function openSettings() {
  syncSettingsUI();
  updateDashboardMeta();
  checkServerStatus();
  els.settingsBackdrop.classList.remove("hidden");
  els.settingsBackdrop.setAttribute("aria-hidden", "false");
}

function closeSettings() {
  readSettingsFromUI();
  els.settingsBackdrop.classList.add("hidden");
  els.settingsBackdrop.setAttribute("aria-hidden", "true");
  refreshSpeechRecognition();
}

function appendMessage(role, text, metaText = "", isError = false) {
  const wrapper = document.createElement("div");
  wrapper.className = `message ${role}${isError ? " error" : ""}`;

  const bubble = document.createElement("div");
  bubble.className = "message-bubble";

  const textEl = document.createElement("div");
  textEl.className = "message-text";
  textEl.textContent = text;
  bubble.appendChild(textEl);

  if (metaText) {
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = metaText;
    bubble.appendChild(meta);
  }

  wrapper.appendChild(bubble);
  els.chatStage.appendChild(wrapper);
  els.chatStage.scrollTop = els.chatStage.scrollHeight;
  return { wrapper, bubble, textEl };
}

function setSendingUI(sending) {
  state.isSending = sending;
  els.sendBtn.classList.toggle("aborting", sending);
  els.sendBtn.type = sending ? "button" : "submit";
  els.sendBtn.title = sending ? "Stop generating" : "Send";
  els.sendBtn.setAttribute("aria-label", sending ? "Stop generating" : "Send message");
  els.sendBtn.innerHTML = sending ? STOP_ICON_SVG : SEND_ICON_SVG;
}

function abortActiveRequest() {
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  stopCurrentSpeech();
}

async function sendMessage(text) {
  const prompt = text.trim();
  if (!prompt || state.isSending) return;

  stopCurrentSpeech();
  const controller = new AbortController();
  state.abortController = controller;
  setSendingUI(true);

  els.promptInput.value = "";
  autoResizeTextarea();

  appendMessage("user", prompt);
  state.history.push({ role: "user", content: prompt });

  const active = resolveActiveBackend();
  const pending = appendMessage(
    "assistant",
    "Thinking...",
    `${active.type === "online" ? formatProviderName(active.provider) : "Local"} · ${active.model}`
  );

  const ttsSession = state.settings.ttsEnabled ? createStreamingTtsSession() : null;
  let streamedText = "";

  try {
    const onStream = (partial) => {
      streamedText = partial;
      pending.textEl.textContent = partial || "Thinking...";
      els.chatStage.scrollTop = els.chatStage.scrollHeight;
      ttsSession?.pushText(partial);
    };

    const onStatus = (statusText) => {
      if (!streamedText && statusText) {
        pending.textEl.textContent = statusText;
      }
    };

    const onModelFallback = (fallbackModel) => {
      state.settings.onlineModel = fallbackModel;
      saveSettings();
      syncSettingsUI();
      updateDashboardMeta();
    };

    const reply =
      active.type === "online"
        ? await callOnlineApi(active, { onStream, onModelFallback, signal: controller.signal })
        : await callLocalApi(active, { onStream, onStatus, signal: controller.signal });

    pending.textEl.textContent = reply;
    state.history.push({ role: "assistant", content: reply });
    ttsSession?.flush(reply);
  } catch (err) {
    ttsSession?.cancel();
    if (err?.name === "AbortError" || controller.signal.aborted) {
      if (streamedText) {
        pending.textEl.textContent = streamedText;
        state.history.push({ role: "assistant", content: streamedText });
      } else {
        pending.textEl.textContent = "Stopped.";
      }
    } else {
      pending.wrapper.classList.add("error");
      pending.textEl.textContent = `Request failed (${active.type} · ${active.model}): ${err.message}`;
    }
  } finally {
    if (state.abortController === controller) {
      state.abortController = null;
    }
    setSendingUI(false);
    els.chatStage.scrollTop = els.chatStage.scrollHeight;
  }
}

function toggleMicrophone() {
  if (!isSpeechRecognitionSupported()) {
    appendMessage(
      "assistant",
      "Voice input requires a browser with Web Speech API support (e.g. Chrome or Edge).",
      "System",
      true
    );
    return;
  }

  state.isDictating = !state.isDictating;
  state.wakeActiveCapture = false;
  refreshSpeechRecognition();
}

function autoResizeTextarea() {
  els.promptInput.style.height = "auto";
  els.promptInput.style.height = `${Math.min(els.promptInput.scrollHeight, 150)}px`;
}

// Key Analysis
let keyAnalyzeTimer = null;
let keyAnalyzeController = null;

async function handleAnalyzeApiKey(rawKey) {
  if (keyAnalyzeController) {
    keyAnalyzeController.abort();
    keyAnalyzeController = null;
  }

  const apiKey = normalizeApiKey(rawKey);
  if (!apiKey) {
    els.onlineModel.value = "";
    els.keyAnalysisStatus.textContent = "";
    renderDetectedModelList([]);
    readSettingsFromUI();
    return;
  }

  const inferred = inferProviderFromKey(apiKey);
  if (inferred && els.onlineProvider.value !== inferred) {
    els.onlineProvider.value = inferred;
    els.customUrlGroup.classList.toggle("hidden", inferred !== "custom");
  }
  const provider = els.onlineProvider.value;

  if (apiKey.length < 12) {
    els.keyAnalysisStatus.textContent = "Enter full API key to analyze available models...";
    readSettingsFromUI();
    return;
  }

  els.keyAnalysisStatus.textContent = `Analyzing ${formatProviderName(provider)} API key...`;
  const controller = new AbortController();
  keyAnalyzeController = controller;

  try {
    const { chatModels, best } = await analyzeProviderKey(
      provider,
      apiKey,
      els.onlineBaseUrl.value.trim(),
      controller.signal
    );
    if (controller.signal.aborted) return;

    if (chatModels.length > 0) {
      renderDetectedModelList(chatModels);
      els.onlineModel.value = best;
      state.settings.providerConfigs = state.settings.providerConfigs || {};
      state.settings.providerConfigs[provider] = {
        key: apiKey,
        model: best,
        baseUrl: els.onlineBaseUrl.value.trim(),
        detectedModels: chatModels,
      };
      els.keyAnalysisStatus.textContent = `Detected ${formatProviderName(provider)} · ${chatModels.length} chat models available · Using ${best}`;
    } else {
      const fallback = PROVIDER_DEFAULT_MODELS[provider] || "";
      els.onlineModel.value = els.onlineModel.value.trim() || fallback;
      els.keyAnalysisStatus.textContent = `Key saved for ${formatProviderName(provider)}.`;
    }
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) return;
    els.keyAnalysisStatus.textContent = `Key check failed (${formatProviderName(provider)}): ${err.message}`;
  } finally {
    if (keyAnalyzeController === controller) {
      keyAnalyzeController = null;
    }
  }

  readSettingsFromUI();
}

// Local Server Control (unified FastAPI on port 8000)
async function checkServerStatus() {
  const displayOrigin =
    typeof window !== "undefined" && window.location.protocol.startsWith("http")
      ? window.location.origin
      : DEFAULT_SERVER_ORIGIN;

  try {
    await checkServerConnection();
    els.serverStatusText.textContent = `Running on ${displayOrigin}`;
    els.serverActionBtn.textContent = "Check Server";
    els.stopServerBtn.classList.remove("hidden");
    return true;
  } catch {
    els.serverStatusText.textContent =
      "Offline — run start.bat in G:\\AI FOLDER (browsers cannot launch local processes directly)";
    els.serverActionBtn.textContent = "Copy Start Command";
    els.stopServerBtn.classList.add("hidden");
    return false;
  }
}

async function stopServer() {
  try {
    await shutdownServer();
  } catch {
    // connection closes as process exits
  }
  els.serverStatusText.textContent = "Server stopped. Run G:\\AI FOLDER\\start.bat to start it again.";
  els.serverActionBtn.textContent = "Copy Start Command";
  els.stopServerBtn.classList.add("hidden");
}

// Model Switcher Popover
function closeModelMenu() {
  els.modelMenu.classList.add("hidden");
  els.modelSwitcherBtn.setAttribute("aria-expanded", "false");
}

async function toggleModelMenu() {
  const isOpen = !els.modelMenu.classList.contains("hidden");
  if (isOpen) {
    closeModelMenu();
    return;
  }

  els.modelMenu.innerHTML = `<div class="model-menu-header">Loading local models...</div>`;
  els.modelMenu.classList.remove("hidden");
  els.modelSwitcherBtn.setAttribute("aria-expanded", "true");

  const localModels = await fetchLocalModels();
  const active = resolveActiveBackend();
  const hasOnlineKey = Boolean(state.settings.onlineApiKey?.trim());

  els.modelMenu.innerHTML = "";

  const localHeader = document.createElement("div");
  localHeader.className = "model-menu-header";
  localHeader.textContent = "Local Models (Ollama)";
  els.modelMenu.appendChild(localHeader);

  const modelsToShow =
    localModels.length > 0
      ? localModels
      : [{ name: state.settings.localModel || DEFAULT_SETTINGS.localModel, size: "Configured" }];

  for (const m of modelsToShow) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "option";
    const isActive = active.type === "local" && active.model === m.name;
    btn.className = `model-option${isActive ? " active" : ""}`;
    btn.setAttribute("aria-selected", String(isActive));

    const nameSpan = document.createElement("span");
    nameSpan.textContent = m.name;
    const badgeSpan = document.createElement("span");
    badgeSpan.className = "model-option-badge";
    badgeSpan.textContent = m.size;

    btn.appendChild(nameSpan);
    btn.appendChild(badgeSpan);
    btn.addEventListener("click", () => {
      state.settings.localModel = m.name;
      state.settings.routingMode = hasOnlineKey ? "local" : "auto";
      saveSettings();
      syncSettingsUI();
      updateDashboardMeta();
      closeModelMenu();
    });
    els.modelMenu.appendChild(btn);
  }

  const configuredProviders = Object.entries(state.settings.providerConfigs || {}).filter(
    ([, cfg]) => cfg && cfg.key && cfg.key.trim().length > 0
  );

  if (configuredProviders.length > 0) {
    const onlineHeader = document.createElement("div");
    onlineHeader.className = "model-menu-header";
    onlineHeader.textContent = "Online APIs";
    els.modelMenu.appendChild(onlineHeader);

    for (const [provider, cfg] of configuredProviders) {
      const modelName = cfg.model || PROVIDER_DEFAULT_MODELS[provider] || "online-model";
      const onlineBtn = document.createElement("button");
      onlineBtn.type = "button";
      onlineBtn.role = "option";
      const isOnlineActive = active.type === "online" && active.provider === provider;
      onlineBtn.className = `model-option${isOnlineActive ? " active" : ""}`;
      onlineBtn.setAttribute("aria-selected", String(isOnlineActive));

      const nameSpan = document.createElement("span");
      nameSpan.textContent = modelName;
      const badgeSpan = document.createElement("span");
      badgeSpan.className = "model-option-badge";
      badgeSpan.textContent = formatProviderName(provider);

      onlineBtn.appendChild(nameSpan);
      onlineBtn.appendChild(badgeSpan);
      onlineBtn.addEventListener("click", () => {
        state.settings.onlineProvider = provider;
        state.settings.onlineModel = modelName;
        state.settings.onlineApiKey = cfg.key;
        state.settings.onlineBaseUrl = cfg.baseUrl || "";
        state.settings.routingMode = "auto";
        saveSettings();
        syncSettingsUI();
        updateDashboardMeta();
        closeModelMenu();
      });
      els.modelMenu.appendChild(onlineBtn);
    }
  }
}

// Event Listeners
els.settingsBtn.addEventListener("click", openSettings);
els.closeSettingsBtn.addEventListener("click", closeSettings);
els.saveSettingsBtn.addEventListener("click", closeSettings);

els.settingsBackdrop.addEventListener("click", (e) => {
  if (e.target === els.settingsBackdrop) closeSettings();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!els.settingsBackdrop.classList.contains("hidden")) {
      closeSettings();
    } else if (!els.modelMenu.classList.contains("hidden")) {
      closeModelMenu();
    } else if (state.isSending) {
      abortActiveRequest();
    }
  }
});

els.onlineProvider.addEventListener("change", () => {
  const provider = els.onlineProvider.value;
  const saved = state.settings.providerConfigs?.[provider];
  els.customUrlGroup.classList.toggle("hidden", provider !== "custom");
  els.onlineApiKey.value = saved?.key || "";
  els.onlineModel.value = saved?.key ? saved?.model || "" : "";
  els.onlineBaseUrl.value = saved?.baseUrl || "";
  els.keyAnalysisStatus.textContent = "";
  renderDetectedModelList(saved?.detectedModels || []);
  readSettingsFromUI();
  if (saved?.key && !saved?.model) {
    handleAnalyzeApiKey(saved.key);
  }
});

els.onlineApiKey.addEventListener("input", () => {
  clearTimeout(keyAnalyzeTimer);
  const val = els.onlineApiKey.value;
  if (!val.trim()) {
    handleAnalyzeApiKey("");
    return;
  }
  readSettingsFromUI();
  keyAnalyzeTimer = setTimeout(() => handleAnalyzeApiKey(val), 450);
});

[
  els.routingMode,
  els.onlineModel,
  els.onlineBaseUrl,
  els.localEndpoint,
  els.localModel,
  els.wakeWordInput,
  els.wakeWordToggle,
  els.ttsToggle,
  els.elevenLabsApiKey,
  els.elevenLabsVoiceId,
].forEach((el) => {
  el.addEventListener("input", readSettingsFromUI);
  el.addEventListener("change", readSettingsFromUI);
});

els.toggleKeyVis.addEventListener("click", () => {
  const isPassword = els.onlineApiKey.type === "password";
  els.onlineApiKey.type = isPassword ? "text" : "password";
  els.toggleKeyVis.textContent = isPassword ? "Hide" : "Show";
});

els.toggleElKeyVis.addEventListener("click", () => {
  const isPassword = els.elevenLabsApiKey.type === "password";
  els.elevenLabsApiKey.type = isPassword ? "text" : "password";
  els.toggleElKeyVis.textContent = isPassword ? "Hide" : "Show";
});

els.clearChatBtn.addEventListener("click", () => {
  abortActiveRequest();
  state.history = [];
  els.chatStage.innerHTML = "";
});

els.serverActionBtn.addEventListener("click", async () => {
  const isUp = await checkServerStatus();
  if (!isUp) {
    const cmd = 'cd /d "G:\\AI FOLDER" && uvicorn server:app --host 127.0.0.1 --port 8000';
    try {
      await navigator.clipboard.writeText(cmd);
      els.serverStatusText.textContent =
        "Offline — start command copied! Paste in terminal or run G:\\AI FOLDER\\start.bat.";
    } catch {
      els.serverStatusText.textContent = `Offline — run: ${cmd}`;
    }
  }
});

els.stopServerBtn.addEventListener("click", stopServer);

els.promptInput.addEventListener("input", autoResizeTextarea);

els.promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage(els.promptInput.value);
  }
});

els.promptForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.isSending) {
    abortActiveRequest();
    return;
  }
  sendMessage(els.promptInput.value);
});

els.sendBtn.addEventListener("click", (e) => {
  if (state.isSending) {
    e.preventDefault();
    abortActiveRequest();
  }
});

els.micBtn.addEventListener("click", toggleMicrophone);

els.modelSwitcherBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleModelMenu();
});

document.addEventListener("click", (e) => {
  if (!els.modelMenu.classList.contains("hidden") && !els.modelMenu.contains(e.target)) {
    closeModelMenu();
  }
});

// Initialize
syncSettingsUI();
updateDashboardMeta();
refreshSpeechRecognition();
