import {
  OPENAI_COMPAT_ENDPOINTS,
  SYSTEM_PROMPT,
  filterChatModels,
  getRecentHistory,
  getMessagesWithSystem,
  getServerBaseUrl,
  normalizeApiKey,
  pickPreferredModel,
  state,
} from "./state.js";

export function getLocalRequestUrl(configuredUrl) {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    try {
      const parsed = new URL(configuredUrl);
      if ((parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") && parsed.port === "11434") {
        return `/ollama${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // fall through
    }
  }
  return configuredUrl;
}

export async function readApiError(res) {
  const raw = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(raw);
    const msg = parsed?.error?.message || parsed?.error || parsed?.message;
    if (msg) return `HTTP ${res.status}: ${msg}`;
  } catch {
    // ignore
  }
  return raw ? `HTTP ${res.status}: ${raw.slice(0, 200)}` : `HTTP ${res.status}`;
}

export async function onlineFetch(url, options = {}, signal) {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return fetch(`${getServerBaseUrl()}/api/online`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        method: options.method || "POST",
        headers: options.headers || {},
        body: options.body,
      }),
      signal,
    });
  }
  return fetch(url, { ...options, signal });
}

/**
 * Reads an SSE or NDJSON stream line-by-line, flushing any trailing partial line at EOF.
 */
async function consumeLineStream(response, onLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line) onLine(line);
    }
  }

  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail) onLine(tail);
}

async function readNdjsonLocalStream(response, { onStream, onStatus } = {}) {
  let fullText = "";
  let doneReply = "";

  await consumeLineStream(response, (line) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    if (parsed.type === "status") {
      if (parsed.text) onStatus?.(parsed.text);
      return;
    }
    if (parsed.type === "token") {
      const delta = parsed.delta || "";
      if (delta) {
        fullText += delta;
        onStream?.(fullText, delta);
      }
      return;
    }
    if (parsed.type === "done") {
      if (typeof parsed.reply === "string" && parsed.reply.length > 0) {
        doneReply = parsed.reply;
      }
      return;
    }
    if (parsed.type === "error") {
      throw new Error(parsed.error || "Local stream error.");
    }
  });

  return doneReply || fullText || "No response text returned.";
}

async function readOpenAiOrOllamaStream(response, onStream) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json") || !response.body) {
    const data = await response.json();
    if (data.choices?.[0]?.message?.content) return data.choices[0].message.content;
    if (data.message?.content) return data.message.content;
    throw new Error("Unexpected response format.");
  }

  let fullText = "";
  await consumeLineStream(response, (line) => {
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload);
      const delta = parsed.choices?.[0]?.delta?.content ?? parsed.message?.content ?? "";
      if (delta) {
        fullText += delta;
        onStream?.(fullText, delta);
      }
    } catch {
      // ignore non-JSON SSE keepalive/comment lines
    }
  });

  return fullText || "No response text returned.";
}

async function readGeminiStream(response, onStream) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json") || !response.body) {
    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "No response text returned.";
  }

  let fullText = "";
  await consumeLineStream(response, (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload);
      const parts = parsed.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return;
      const delta = parts.map((p) => p.text || "").join("");
      if (delta) {
        fullText += delta;
        onStream?.(fullText, delta);
      }
    } catch {
      // ignore partial/metadata line
    }
  });

  return fullText || "No response text returned.";
}

async function readAnthropicStream(response, onStream) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json") || !response.body) {
    const data = await response.json();
    return data.content?.[0]?.text || "No response text returned.";
  }

  let fullText = "";
  await consumeLineStream(response, (line) => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (parsed.type === "error") {
      throw new Error(parsed.error?.message || "Anthropic stream error.");
    }
    if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
      const delta = parsed.delta.text || "";
      if (delta) {
        fullText += delta;
        onStream?.(fullText, delta);
      }
    }
  });

  return fullText || "No response text returned.";
}

export async function callLocalApi(active, { onStream, onStatus, signal } = {}) {
  const messages = getMessagesWithSystem(10);
  const lastUser = [...state.history].reverse().find((m) => m.role === "user");
  const serverBase = getServerBaseUrl();
  const chatBody = JSON.stringify({
    prompt: lastUser?.content || "",
    model: active.model,
    messages,
  });

  // 1. Prefer unified streaming endpoint (/chat/stream on HTTP, or http://127.0.0.1:8000/chat/stream)
  try {
    const streamRes = await fetch(`${serverBase}/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chatBody,
      signal,
    });
    if (streamRes.ok && streamRes.body) {
      return await readNdjsonLocalStream(streamRes, { onStream, onStatus });
    }
    if (![404, 405, 501].includes(streamRes.status)) {
      throw new Error(await readApiError(streamRes));
    }
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) throw err;
    // Only fall back on missing endpoint or unreachable server
  }

  // 2. Fallback to non-streaming /chat on unified backend
  try {
    const chatRes = await fetch(`${serverBase}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chatBody,
      signal,
    });
    if (chatRes.ok) {
      const data = await chatRes.json();
      if (typeof data.reply === "string") {
        onStream?.(data.reply, data.reply);
        return data.reply;
      }
    }
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) throw err;
    // Fall back to direct Ollama endpoint
  }

  // 3. Fallback to direct Ollama endpoint
  const configuredEndpoint = state.settings.localEndpoint;
  const endpoint = getLocalRequestUrl(configuredEndpoint);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: active.model,
      messages,
      stream: true,
      keep_alive: "15m",
    }),
    signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} from ${configuredEndpoint}${errText ? ` — ${errText}` : ""}`);
  }

  return readOpenAiOrOllamaStream(response, onStream);
}

function buildGeminiContents(limit = 10) {
  const contents = [];
  for (const msg of getRecentHistory(limit)) {
    const role = msg.role === "assistant" ? "model" : "user";
    if (contents.length === 0 && role !== "user") continue;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text: msg.content });
    } else {
      contents.push({ role, parts: [{ text: msg.content }] });
    }
  }
  return contents;
}

function buildAnthropicMessages(limit = 10) {
  const msgs = [];
  for (const msg of getRecentHistory(limit)) {
    const role = msg.role === "assistant" ? "assistant" : "user";
    if (msgs.length === 0 && role !== "user") continue;
    const prev = msgs[msgs.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n${msg.content}`;
    } else {
      msgs.push({ role, content: msg.content });
    }
  }
  return msgs;
}

async function findFallbackGeminiModel(apiKey, signal) {
  const res = await onlineFetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    { method: "GET", headers: {} },
    signal
  );
  if (!res.ok) return null;
  const data = await res.json();
  const supported = (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""));

  return (
    supported.find((n) => n === "gemini-2.5-flash") ||
    supported.find((n) => n === "gemini-2.0-flash") ||
    supported.find((n) => n.includes("flash")) ||
    supported[0] ||
    null
  );
}

export async function callOnlineApi(active, { onStream, onModelFallback, signal } = {}) {
  const provider = active.provider;
  const apiKey = normalizeApiKey(
    state.settings.onlineApiKey || state.settings.providerConfigs?.[provider]?.key || ""
  );
  if (!apiKey) {
    throw new Error(`Missing API key for ${provider}. Open Settings and enter a valid key.`);
  }

  if (OPENAI_COMPAT_ENDPOINTS[provider] || provider === "custom") {
    const url =
      provider === "custom" && state.settings.onlineBaseUrl
        ? state.settings.onlineBaseUrl
        : OPENAI_COMPAT_ENDPOINTS[provider] || "https://api.openai.com/v1/chat/completions";

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    };
    if (provider === "openrouter") {
      headers["HTTP-Referer"] =
        (typeof window !== "undefined" && window.location.origin) || "http://127.0.0.1:8000";
      headers["X-Title"] = "Local AI Interface";
    }

    const res = await onlineFetch(
      url,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: active.model,
          messages: getMessagesWithSystem(10),
          stream: true,
        }),
      },
      signal
    );
    if (!res.ok) throw new Error(await readApiError(res));
    return readOpenAiOrOllamaStream(res, onStream);
  }

  if (provider === "gemini") {
    const cleanModel = (active.model || "gemini-2.5-flash").replace(/^models\//, "");
    const contents = buildGeminiContents(10);
    const requestBody = JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
    });

    const sendGeminiStream = (modelName) =>
      onlineFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody,
        },
        signal
      );

    let res = await sendGeminiStream(cleanModel);
    if (res.status === 404) {
      const fallbackModel = await findFallbackGeminiModel(apiKey, signal);
      if (fallbackModel && fallbackModel !== cleanModel) {
        onModelFallback?.(fallbackModel);
        res = await sendGeminiStream(fallbackModel);
      }
    }

    if (!res.ok) throw new Error(await readApiError(res));
    return readGeminiStream(res, onStream);
  }

  if (provider === "anthropic") {
    const res = await onlineFetch(
      "https://api.anthropic.com/v1/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: active.model,
          max_tokens: 1024,
          system: SYSTEM_PROMPT,
          messages: buildAnthropicMessages(10),
          stream: true,
        }),
      },
      signal
    );
    if (!res.ok) throw new Error(await readApiError(res));
    return readAnthropicStream(res, onStream);
  }

  throw new Error(`Unsupported provider: ${provider}`);
}

export async function analyzeProviderKey(provider, rawApiKey, customBaseUrl, signal) {
  const apiKey = normalizeApiKey(rawApiKey);
  let models = [];
  if (provider === "gemini") {
    const res = await onlineFetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { method: "GET", headers: {} },
      signal
    );
    if (!res.ok) throw new Error(await readApiError(res));
    const data = await res.json();
    models = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => m.name.replace(/^models\//, ""));
  } else if (provider === "anthropic") {
    const res = await onlineFetch(
      "https://api.anthropic.com/v1/models",
      {
        method: "GET",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
      },
      signal
    );
    if (!res.ok) throw new Error(await readApiError(res));
    const data = await res.json();
    models = (data.data || []).map((m) => m.id).filter(Boolean);
  } else {
    if (provider === "openrouter") {
      const authRes = await onlineFetch(
        "https://openrouter.ai/api/v1/auth/key",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${apiKey}` },
        },
        signal
      );
      if (!authRes.ok) throw new Error(await readApiError(authRes));
    }

    const chatUrl =
      provider === "custom" && customBaseUrl
        ? customBaseUrl
        : OPENAI_COMPAT_ENDPOINTS[provider];
    if (chatUrl) {
      const modelsUrl = chatUrl.replace(/\/chat\/completions\/?$/, "/models");
      const res = await onlineFetch(
        modelsUrl,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${apiKey}` },
        },
        signal
      );
      if (!res.ok) throw new Error(await readApiError(res));
      const data = await res.json();
      models = (data.data || []).map((m) => m.id).filter(Boolean);
    }
  }

  const chatModels = filterChatModels(models);
  const best = pickPreferredModel(provider, chatModels);
  return { chatModels, best };
}

function normalizeModelList(rawList) {
  return (rawList || [])
    .map((m) => {
      if (typeof m === "string") return { name: m, size: "Local" };
      const name = m.name || m.model || "";
      let size = "Local";
      if (typeof m.size === "number" && m.size > 0) {
        size = `${(m.size / 1e9).toFixed(1)} GB`;
      } else if (typeof m.size === "string" && m.size) {
        size = m.size;
      }
      return name ? { name, size } : null;
    })
    .filter(Boolean);
}

export async function fetchLocalModels(signal) {
  const serverBase = getServerBaseUrl();
  try {
    const res = await fetch(`${serverBase}/api/local/models`, { cache: "no-store", signal });
    if (res.ok) {
      const data = await res.json();
      const list = normalizeModelList(Array.isArray(data) ? data : data.models);
      if (list.length > 0) return list;
    }
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) throw err;
  }

  const tagsUrl = getLocalRequestUrl("http://localhost:11434/api/tags");
  try {
    const res = await fetch(tagsUrl, { signal });
    if (!res.ok) return [];
    const data = await res.json();
    return normalizeModelList(data.models);
  } catch {
    return [];
  }
}

export async function checkServerConnection() {
  const baseUrl = getServerBaseUrl();
  const res = await fetch(`${baseUrl}/api/tts/status`, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function shutdownServer() {
  const baseUrl = getServerBaseUrl();
  await fetch(`${baseUrl}/api/server/shutdown`, { method: "POST" });
}
