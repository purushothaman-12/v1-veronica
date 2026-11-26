export const STORAGE_KEY = "charcoal_ai_settings_v2";
export const DEFAULT_SERVER_ORIGIN = "http://127.0.0.1:8000";

export const DEFAULT_SETTINGS = {
  routingMode: "auto", // "auto" | "local" | "online"
  onlineProvider: "openai", // "openai" | "gemini" | "anthropic" | "openrouter" | "groq" | "xai" | "deepseek" | "custom"
  onlineModel: "",
  onlineApiKey: "",
  onlineBaseUrl: "",
  providerConfigs: {},
  localEndpoint: "http://localhost:11434/v1/chat/completions",
  localModel: "gemma4:e4b",
  wakeWord: "hey nova",
  wakeWordEnabled: false,
  ttsEnabled: true,
  elevenLabsApiKey: "",
  elevenLabsVoiceId: "bxiObU1YDrf7lrFAyV99",
};

export const PROVIDER_DEFAULT_MODELS = {
  openai: "gpt-4o-mini",
  gemini: "gemini-2.5-flash",
  anthropic: "claude-3-5-sonnet-latest",
  openrouter: "openai/gpt-4o-mini",
  groq: "llama-3.3-70b-versatile",
  xai: "grok-2-latest",
  deepseek: "deepseek-chat",
  custom: "gpt-4o-mini",
};

export const OPENAI_COMPAT_ENDPOINTS = {
  openai: "https://api.openai.com/v1/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  groq: "https://api.groq.com/openai/v1/chat/completions",
  xai: "https://api.x.ai/v1/chat/completions",
  deepseek: "https://api.deepseek.com/v1/chat/completions",
};

export const NON_CHAT_MODEL_PATTERN =
  /(whisper|tts|embedding|moderation|dall-e|imagen|prompt-guard|llama-guard|shieldgemma|safeguard|orpheus|aqa|bison|gecko|transcribe|realtime|audio)/i;

export const SYSTEM_PROMPT =
  "You are a concise voice AI assistant. Active workspace directory: G:\\AI FOLDER. Always respond strictly in plain, natural English in 1 to 2 short sentences. Never output fake tool calls, XML/HTML tags, or code blocks unless the user explicitly asks for code.";

export function isChatModel(modelId) {
  return Boolean(modelId) && !NON_CHAT_MODEL_PATTERN.test(modelId);
}

export function filterChatModels(models) {
  const chatOnly = models.filter(isChatModel);
  return chatOnly.length > 0 ? chatOnly : models;
}

export function pickPreferredModel(provider, models) {
  const candidates = filterChatModels(models);
  if (!candidates.length) return PROVIDER_DEFAULT_MODELS[provider] || "";
  if (provider === "gemini") {
    return (
      candidates.find((n) => n === "gemini-2.5-flash") ||
      candidates.find((n) => n === "gemini-2.0-flash") ||
      candidates.find((n) => n.includes("flash")) ||
      candidates[0]
    );
  }
  if (provider === "openai") {
    return (
      candidates.find((n) => n === "gpt-4o-mini") ||
      candidates.find((n) => n === "gpt-4o") ||
      candidates.find((n) => n.startsWith("gpt-4")) ||
      candidates.find((n) => n.startsWith("gpt-")) ||
      candidates[0]
    );
  }
  if (provider === "anthropic") {
    return candidates.find((n) => n.includes("sonnet")) || candidates[0];
  }
  if (provider === "groq") {
    return (
      candidates.find((n) => n === "llama-3.3-70b-versatile") ||
      candidates.find((n) => n === "llama-3.1-8b-instant") ||
      candidates.find((n) => n.includes("llama-3.3")) ||
      candidates.find((n) => n.includes("llama-3.1")) ||
      candidates.find((n) => n.includes("qwen")) ||
      candidates[0]
    );
  }
  if (provider === "deepseek") {
    return candidates.find((n) => n === "deepseek-chat") || candidates[0];
  }
  return candidates.find((n) => n === PROVIDER_DEFAULT_MODELS[provider]) || candidates[0];
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const merged = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    if (merged.localModel === "llama3.2") {
      merged.localModel = DEFAULT_SETTINGS.localModel;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    }
    merged.providerConfigs = merged.providerConfigs || {};
    if (merged.onlineModel && !isChatModel(merged.onlineModel)) {
      const savedList = merged.providerConfigs[merged.onlineProvider]?.detectedModels || [];
      merged.onlineModel = pickPreferredModel(merged.onlineProvider, savedList);
      if (merged.providerConfigs[merged.onlineProvider]) {
        merged.providerConfigs[merged.onlineProvider].model = merged.onlineModel;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    }
    if (merged.onlineApiKey && merged.onlineProvider && !merged.providerConfigs[merged.onlineProvider]?.key) {
      merged.providerConfigs[merged.onlineProvider] = {
        key: merged.onlineApiKey,
        model: merged.onlineModel || PROVIDER_DEFAULT_MODELS[merged.onlineProvider] || "",
        baseUrl: merged.onlineBaseUrl || "",
      };
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export const state = {
  settings: loadSettings(),
  history: [],
  isSending: false,
  abortController: null,
  isDictating: false,
  wakeActiveCapture: false,
  recognition: null,
  currentAudio: null,
  activeTtsSession: null,
};

export function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
}

export function getServerBaseUrl() {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return "";
  }
  return DEFAULT_SERVER_ORIGIN;
}

export function resolveActiveBackend() {
  const s = state.settings;
  const hasKey = Boolean(s.onlineApiKey && s.onlineApiKey.trim().length > 0);

  let mode = "local";
  if (s.routingMode === "online" || s.routingMode === "auto") {
    mode = hasKey ? "online" : "local";
  }

  if (mode === "online") {
    return {
      type: "online",
      provider: s.onlineProvider,
      model: (s.onlineModel || PROVIDER_DEFAULT_MODELS[s.onlineProvider] || "online-model").trim(),
      hasKey,
    };
  }

  return {
    type: "local",
    provider: "local",
    model: (s.localModel || DEFAULT_SETTINGS.localModel).trim(),
    hasKey,
  };
}

export function formatProviderName(provider) {
  switch (provider) {
    case "openai": return "OpenAI";
    case "gemini": return "Gemini";
    case "anthropic": return "Anthropic";
    case "openrouter": return "OpenRouter";
    case "groq": return "Groq";
    case "xai": return "xAI";
    case "deepseek": return "DeepSeek";
    case "custom": return "Custom";
    default: return "Local";
  }
}

export function normalizeApiKey(rawKey) {
  let key = String(rawKey || "").trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(key)) {
    key = key.replace(/^bearer\s+/i, "").trim();
  }
  return key;
}

export function inferProviderFromKey(apiKey) {
  const k = normalizeApiKey(apiKey);
  if (!k) return null;
  if (k.startsWith("AIza")) return "gemini";
  if (k.startsWith("sk-ant-")) return "anthropic";
  if (k.startsWith("sk-or-v1-") || k.startsWith("sk-or-")) return "openrouter";
  if (k.startsWith("gsk_")) return "groq";
  if (k.startsWith("xai-")) return "xai";
  if (
    k.startsWith("sk-") &&
    state.settings.onlineProvider !== "deepseek" &&
    state.settings.onlineProvider !== "custom"
  ) {
    return "openai";
  }
  return null;
}

export function getRecentHistory(limit = 10) {
  return state.history.slice(-limit);
}

export function getMessagesWithSystem(limit = 10) {
  return [{ role: "system", content: SYSTEM_PROMPT }, ...getRecentHistory(limit)];
}
