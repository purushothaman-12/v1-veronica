import { DEFAULT_SETTINGS, getServerBaseUrl, state } from "./state.js";

export function extractSpeakableText(rawText) {
  let cleaned = String(rawText || "");
  // Remove fenced code blocks, fake tool-call blocks, and HTML/XML tags
  cleaned = cleaned.replace(/```[\s\S]*?```/g, " ");
  cleaned = cleaned.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, " ");
  cleaned = cleaned.replace(/(?:^|\n)\s*name:\s*[^\n]+\s*\n\s*arguments:\s*\{[\s\S]*?\}/gi, " ");
  cleaned = cleaned.replace(/`[^`]*`/g, " ");
  cleaned = cleaned.replace(/<\/?[^>]+>/g, " ");
  // Strip markdown formatting while keeping readable prose
  cleaned = cleaned.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  cleaned = cleaned.replace(/[*_~#>]/g, " ");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  return cleaned;
}

/**
 * Finds the earliest index where an unclosed code fence, inline code,
 * tool-call block, XML/HTML tag, or markdown link begins, so streaming
 * TTS never speaks partial non-prose tokens mid-stream.
 */
function findSafePrefixEnd(raw) {
  let i = 0;
  const len = raw.length;

  while (i < len) {
    if (raw.startsWith("```", i)) {
      const closeIdx = raw.indexOf("```", i + 3);
      if (closeIdx === -1) return i;
      i = closeIdx + 3;
      continue;
    }

    if (raw.slice(i, i + 11).toLowerCase() === "<tool_call>") {
      const closeIdx = raw.toLowerCase().indexOf("</tool_call>", i + 11);
      if (closeIdx === -1) return i;
      i = closeIdx + 12;
      continue;
    }

    if (raw[i] === "`") {
      const closeIdx = raw.indexOf("`", i + 1);
      if (closeIdx === -1) return i;
      i = closeIdx + 1;
      continue;
    }

    if (raw[i] === "<" && (i + 1 === len || /[a-zA-Z!/]/.test(raw[i + 1]))) {
      const closeIdx = raw.indexOf(">", i + 1);
      if (closeIdx === -1) return i;
      i = closeIdx + 1;
      continue;
    }

    if (raw[i] === "[") {
      const midIdx = raw.indexOf("](", i + 1);
      if (midIdx !== -1) {
        const closeParen = raw.indexOf(")", midIdx + 2);
        if (closeParen === -1) return i;
        i = closeParen + 1;
        continue;
      }
      // Could still become [text](url) if near the end without a newline
      if (raw.indexOf("\n", i) === -1 && raw.indexOf("]", i + 1) === -1) {
        return i;
      }
    }

    i++;
  }

  return len;
}

function splitCompleteSentences(cleanText) {
  const completeSentences = [];
  const boundaryRe = /([.!?]["')\]]*)\s+/g;
  let lastIdx = 0;
  let match;

  while ((match = boundaryRe.exec(cleanText)) !== null) {
    const endPos = match.index + match[1].length;
    const sentence = cleanText.slice(lastIdx, endPos).trim();
    if (sentence) completeSentences.push(sentence);
    lastIdx = boundaryRe.lastIndex;
  }

  const remainder = cleanText.slice(lastIdx).trim();
  return { completeSentences, remainder };
}

async function fetchTtsAudioPayload(sentenceText, signal) {
  const apiKey = state.settings.elevenLabsApiKey?.trim();
  const voiceId = (state.settings.elevenLabsVoiceId || DEFAULT_SETTINGS.elevenLabsVoiceId).trim();

  if (!apiKey) {
    try {
      const res = await fetch(`${getServerBaseUrl()}/api/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: sentenceText, voiceId }),
        signal,
      });
      if (!res.ok) throw new Error(`Server TTS HTTP ${res.status}`);
      const blob = await res.blob();
      return { type: "blob", url: URL.createObjectURL(blob) };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      return { type: "browser", text: sentenceText };
    }
  }

  if (apiKey && voiceId) {
    try {
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
            "xi-api-key": apiKey,
          },
          body: JSON.stringify({
            text: sentenceText,
            model_id: "eleven_flash_v2_5",
            voice_settings: {
              stability: 0.5,
              similarity_boost: 0.75,
            },
          }),
          signal,
        }
      );
      if (!res.ok) throw new Error(`ElevenLabs HTTP ${res.status}`);
      const blob = await res.blob();
      return { type: "blob", url: URL.createObjectURL(blob) };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      return { type: "browser", text: sentenceText };
    }
  }

  return { type: "browser", text: sentenceText };
}

function playBlobUrl(audioUrl, isCancelled) {
  return new Promise((resolve) => {
    if (isCancelled()) {
      URL.revokeObjectURL(audioUrl);
      resolve();
      return;
    }

    const audio = new Audio(audioUrl);
    state.currentAudio = audio;

    const cleanup = () => {
      URL.revokeObjectURL(audioUrl);
      if (state.currentAudio === audio) state.currentAudio = null;
      resolve();
    };

    audio.onended = cleanup;
    audio.onerror = cleanup;
    audio.play().catch(cleanup);
  });
}

function playBrowserSpeech(text, isCancelled) {
  return new Promise((resolve) => {
    if (isCancelled() || typeof window === "undefined" || !("speechSynthesis" in window)) {
      resolve();
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = resolve;
    utterance.onerror = resolve;
    window.speechSynthesis.speak(utterance);
  });
}

export function stopCurrentSpeech() {
  if (state.activeTtsSession) {
    state.activeTtsSession.cancel();
    state.activeTtsSession = null;
  }
  if (state.currentAudio) {
    state.currentAudio.pause();
    URL.revokeObjectURL(state.currentAudio.src);
    state.currentAudio = null;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

/**
 * Sentence-level queued streaming TTS session.
 * Immediately calls /api/tts as each sentence finishes streaming and plays sequentially.
 */
export function createStreamingTtsSession() {
  stopCurrentSpeech();

  const abortController = new AbortController();
  const queue = [];
  let queuedSentenceCount = 0;
  let flushed = false;
  let isDraining = false;
  let cancelled = false;

  const isCancelled = () => cancelled || abortController.signal.aborted;

  async function drainQueue() {
    if (isDraining) return;
    isDraining = true;

    try {
      while (queue.length > 0 && !isCancelled()) {
        const item = queue.shift();
        let payload;
        try {
          payload = await item.audioPromise;
        } catch {
          continue;
        }

        if (isCancelled()) {
          if (payload?.type === "blob" && payload.url) {
            URL.revokeObjectURL(payload.url);
          }
          break;
        }

        if (payload?.type === "blob" && payload.url) {
          await playBlobUrl(payload.url, isCancelled);
        } else if (payload?.type === "browser" && payload.text) {
          await playBrowserSpeech(payload.text, isCancelled);
        }
      }
    } finally {
      isDraining = false;
      if (queue.length > 0 && !isCancelled()) {
        drainQueue();
      }
    }
  }

  function enqueueSentence(sentenceText) {
    if (isCancelled() || !sentenceText) return;
    const audioPromise = fetchTtsAudioPayload(sentenceText, abortController.signal);
    queue.push({ audioPromise });
    drainQueue();
  }

  const session = {
    pushText(rawText) {
      if (isCancelled() || flushed) return;
      const safeEnd = findSafePrefixEnd(String(rawText || ""));
      const clean = extractSpeakableText(String(rawText || "").slice(0, safeEnd));
      if (!clean) return;

      const { completeSentences } = splitCompleteSentences(clean);
      for (let i = queuedSentenceCount; i < completeSentences.length; i++) {
        enqueueSentence(completeSentences[i]);
      }
      queuedSentenceCount = completeSentences.length;
    },

    flush(finalRawText) {
      if (isCancelled() || flushed) return;
      flushed = true;
      const clean = extractSpeakableText(finalRawText);
      if (!clean) return;

      const { completeSentences, remainder } = splitCompleteSentences(clean);
      for (let i = queuedSentenceCount; i < completeSentences.length; i++) {
        enqueueSentence(completeSentences[i]);
      }
      if (remainder) {
        enqueueSentence(remainder);
      }
      queuedSentenceCount = completeSentences.length + (remainder ? 1 : 0);
    },

    cancel() {
      if (cancelled) return;
      cancelled = true;
      abortController.abort();
      while (queue.length > 0) {
        const dropped = queue.shift();
        dropped.audioPromise
          ?.then((payload) => {
            if (payload?.type === "blob" && payload.url) {
              URL.revokeObjectURL(payload.url);
            }
          })
          .catch(() => {});
      }
      if (state.currentAudio) {
        state.currentAudio.pause();
        URL.revokeObjectURL(state.currentAudio.src);
        state.currentAudio = null;
      }
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    },
  };

  state.activeTtsSession = session;
  return session;
}

export function speakReply(rawText) {
  const session = createStreamingTtsSession();
  session.flush(rawText);
  return session;
}

export function isSpeechRecognitionSupported() {
  return typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

export function syncSpeechRecognition({ onTranscript, onSend, onStateChange } = {}) {
  const SpeechRec =
    typeof window !== "undefined" ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
  if (!SpeechRec) {
    onStateChange?.();
    return;
  }

  if (state.recognition) {
    try {
      state.recognition.onend = null;
      state.recognition.stop();
    } catch {
      // ignore
    }
    state.recognition = null;
  }

  const shouldRun = state.isDictating || state.settings.wakeWordEnabled;
  if (!shouldRun) {
    onStateChange?.();
    return;
  }

  const rec = new SpeechRec();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = "en-US";

  rec.onresult = (event) => {
    let interim = "";
    let finalText = "";

    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcript = event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        finalText += transcript;
      } else {
        interim += transcript;
      }
    }

    const combined = (finalText || interim).trim();
    if (!combined) return;

    if (state.isDictating) {
      onTranscript?.(combined);
      if (finalText.trim()) {
        state.isDictating = false;
        onStateChange?.();
        onSend?.(finalText.trim());
        syncSpeechRecognition({ onTranscript, onSend, onStateChange });
      }
      return;
    }

    // Wake-word passive detection
    const wake = (state.settings.wakeWord || "hey nova").toLowerCase();
    const lower = combined.toLowerCase();
    const wakeIdx = lower.indexOf(wake);

    if (wakeIdx !== -1) {
      state.wakeActiveCapture = true;
      onStateChange?.();

      const afterWake = combined.slice(wakeIdx + wake.length).trim();
      if (afterWake) {
        onTranscript?.(afterWake);
      }

      if (finalText.trim()) {
        state.wakeActiveCapture = false;
        if (afterWake) {
          onStateChange?.();
          onSend?.(afterWake);
        } else {
          // Wake word spoken alone: switch into active dictation for the next phrase
          state.isDictating = true;
          onStateChange?.();
        }
      }
    }
  };

  rec.onerror = () => {
    state.isDictating = false;
    state.wakeActiveCapture = false;
    onStateChange?.();
  };

  rec.onend = () => {
    if (state.settings.wakeWordEnabled || state.isDictating) {
      try {
        rec.start();
      } catch {
        // ignore restart race
      }
    }
  };

  try {
    rec.start();
    state.recognition = rec;
    onStateChange?.();
  } catch {
    onStateChange?.();
  }
}
