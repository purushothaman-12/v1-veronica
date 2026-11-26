import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const OLLAMA_ORIGIN = process.env.OLLAMA_ORIGIN || "http://127.0.0.1:11434";
const DEFAULT_VOICE_ID = "bxiObU1YDrf7lrFAyV99";

const elevenlabs = process.env.ELEVENLABS_API_KEY ? new ElevenLabsClient() : null;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  // ElevenLabs TTS status (never exposes the key)
  if (urlPath === "/api/tts/status" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ configured: Boolean(elevenlabs), defaultVoiceId: DEFAULT_VOICE_ID }));
    return;
  }

  // ElevenLabs TTS endpoint using @elevenlabs/elevenlabs-js SDK
  if (urlPath === "/api/tts" && req.method === "POST") {
    if (!elevenlabs) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "ELEVENLABS_API_KEY is not configured in .env.local." }));
      return;
    }

    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const voiceId = typeof body.voiceId === "string" && body.voiceId.trim()
        ? body.voiceId.trim()
        : DEFAULT_VOICE_ID;

      if (!text) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Missing text." }));
        return;
      }

      const audio = await elevenlabs.textToSpeech.stream(voiceId, {
        text,
        modelId: "eleven_flash_v2_5",
      });

      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "cache-control": "no-store",
      });
      Readable.fromWeb(audio).pipe(res);
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.message || "ElevenLabs TTS failed." }));
    }
    return;
  }

  // Graceful server shutdown endpoint
  if (urlPath === "/api/server/shutdown" && req.method === "POST") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => process.exit(0), 100);
    return;
  }

  // Forward external HTTPS API calls (avoids browser CORS issues for any provider)
  if (urlPath === "/api/online" && req.method === "POST") {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { url, method = "POST", headers = {}, body } = JSON.parse(
        Buffer.concat(chunks).toString("utf8") || "{}"
      );

      if (!url || !url.startsWith("https://")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Target URL must be HTTPS." }));
        return;
      }

      const upstream = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      });

      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") || "application/json",
        "cache-control": "no-store",
      });
      if (upstream.body) {
        Readable.fromWeb(upstream.body).pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.message || "Upstream API request failed." }));
    }
    return;
  }

  // Proxy /ollama/* -> http://127.0.0.1:11434/*
  if (urlPath.startsWith("/ollama/")) {
    const targetPath = urlPath.slice("/ollama".length);
    const targetUrl = new URL(targetPath, OLLAMA_ORIGIN);

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders.host;

    const proxyReq = http.request(
      targetUrl,
      {
        method: req.method,
        headers: forwardHeaders,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, {
          "content-type": proxyRes.headers["content-type"] || "application/json",
          "cache-control": "no-cache",
        });
        proxyRes.pipe(res);
      }
    );

    proxyReq.on("error", (err) => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Ollama unreachable at ${OLLAMA_ORIGIN}: ${err.message}` }));
    });

    req.pipe(proxyReq);
    return;
  }

  // Serve static files
  const safePath = path.normalize(urlPath === "/" ? "/index.html" : urlPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(__dirname, safePath);

  if (!filePath.startsWith(__dirname) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME_TYPES[ext] || "application/octet-stream",
    "cache-control": "no-store, no-cache, must-revalidate",
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`AI Interface running at http://localhost:${PORT}`);
});
