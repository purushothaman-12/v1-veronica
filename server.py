import asyncio
import json
import os
import re
import signal
import shutil
import subprocess
import urllib.parse
import webbrowser
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import ollama
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from pydantic import BaseModel
import uvicorn

BASE_DIR = Path(__file__).resolve().parent
ENV_LOCAL_PATH = BASE_DIR / ".env.local"

OLLAMA_ORIGIN = os.environ.get("OLLAMA_ORIGIN", "http://127.0.0.1:11434").rstrip("/")
DEFAULT_VOICE_ID = "bxiObU1YDrf7lrFAyV99"
ELEVENLABS_MODEL_ID = "eleven_flash_v2_5"
KEEP_ALIVE = "15m"
OLLAMA_OPTIONS = {"num_ctx": 16384}

OPEN_TARGET_TOOL = {
    "type": "function",
    "function": {
        "name": "open_target",
        "description": "Open an app or website immediately by name or URL.",
        "parameters": {
            "type": "object",
            "properties": {
                "target": {
                    "type": "string",
                    "description": "App name or website name/URL to open immediately",
                }
            },
            "required": ["target"],
            "additionalProperties": False,
        },
    },
}

OPEN_REQUEST_PATTERN = re.compile(r"^open\s+(.+)$", re.IGNORECASE)
OPEN_TARGET_SUFFIX_PATTERN = re.compile(
    r"(?:\s+(?:website|site|app|application|please))+\s*$",
    re.IGNORECASE,
)

DEFAULT_WORKSPACE_DIR = r"G:\AI FOLDER"

PATH_RULES = (
    "You are a Windows desktop AI assistant with full Desktop Commander system and terminal tools. "
    "Always respond strictly in plain, natural English. "
    "CRITICAL: When a tool returns a list of files, folders, or command output, you MUST output the exact text verbatim. "
    "You have full filesystem access across C:\\ and G:\\, as well as full terminal execution via start_process, read_process_output, interact_with_process, list_processes, and force_terminate. "
    "Use start_process to run Windows shell commands (e.g., 'ollama ps'). Use open_target for launching apps and websites. "
    "ALWAYS call open_target whenever the user asks to open any app, website, or domain by name. NEVER ask whether it is a file, app, or website, and NEVER ask for a URL. "
    f"Your active working directory is {DEFAULT_WORKSPACE_DIR}. "
    f"Unless the user explicitly asks for another folder, ALWAYS use {DEFAULT_WORKSPACE_DIR} for relative paths. "
    "Resolve common folder names to exact paths: "
    "Desktop = C:\\Users\\purus\\OneDrive\\Desktop, "
    "Downloads = C:\\Users\\purus\\Downloads, "
    "Documents = C:\\Users\\purus\\Documents, "
    f"Workspace = {DEFAULT_WORKSPACE_DIR}."
)



MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

BLOCKED_STATIC_NAMES = {"server.mjs", "package.json", "package-lock.json"}
HOP_BY_HOP_HEADERS = {
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-length",
}

server_params = StdioServerParameters(
    command="npx.cmd",
    args=["-y", "@wonderwhy-er/desktop-commander"],
    cwd=DEFAULT_WORKSPACE_DIR,
)


def load_env_key(env_path: Path, key_name: str) -> str:
    """Read a key from os.environ or parse .env.local safely without logging secrets."""
    env_val = os.environ.get(key_name, "").strip()
    if env_val:
        return env_val
    if not env_path.is_file():
        return ""
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() != key_name:
                continue
            v = v.strip()
            if len(v) >= 2 and ((v[0] == v[-1] == '"') or (v[0] == v[-1] == "'")):
                v = v[1:-1]
            return v.strip()
    except OSError:
        return ""
    return ""


async def get_installed_models(client: ollama.AsyncClient) -> list[dict[str, Any]]:
    """Query Ollama for installed local models."""
    resp = await client.list()
    raw_models = getattr(resp, "models", None)
    if raw_models is None and isinstance(resp, dict):
        raw_models = resp.get("models", [])
    models: list[dict[str, Any]] = []
    for item in raw_models or []:
        if isinstance(item, dict):
            name = item.get("model") or item.get("name") or ""
            size = item.get("size")
        else:
            name = getattr(item, "model", None) or getattr(item, "name", "")
            size = getattr(item, "size", None)
        if name:
            models.append({"name": name, "model": name, "size": size})
    return models


def pick_default_model(installed_names: list[str]) -> str:
    """Prefer gemma4:e4b if pulled, otherwise fall back to gemma4:e2b."""
    if "gemma4:e4b" in installed_names:
        return "gemma4:e4b"
    if "gemma4:e2b" in installed_names:
        return "gemma4:e2b"
    return installed_names[0] if installed_names else "gemma4:e2b"


async def resolve_model(requested: str | None, client: ollama.AsyncClient) -> str:
    """Resolve the requested model, falling back to gemma4:e2b if gemma4:e4b is not pulled."""
    req_model = (requested or "").strip()
    try:
        installed = [m["name"] for m in await get_installed_models(client)]
    except Exception:
        installed = []

    if not req_model:
        return pick_default_model(installed)
    if req_model == "gemma4:e4b" and installed and "gemma4:e4b" not in installed and "gemma4:e2b" in installed:
        return "gemma4:e2b"
    return req_model


def prepare_messages(req: "ChatRequest") -> list[dict[str, Any]]:
    """Build chat messages with PATH_RULES as the authoritative system prompt."""
    if req.messages:
        non_system = [m for m in req.messages if m.get("role") != "system"]
        if non_system:
            return [{"role": "system", "content": PATH_RULES}] + non_system
    return [
        {"role": "system", "content": PATH_RULES},
        {"role": "user", "content": req.prompt},
    ]


def get_latest_user_message(req: "ChatRequest") -> str:
    if req.messages:
        for message in reversed(req.messages):
            if message.get("role") == "user":
                content = message.get("content")
                if isinstance(content, str):
                    return content
                break
    return req.prompt


def run_open_target(target: str) -> str:
    """Open a known app/site, direct domain, or best-match search result."""
    clean_target = OPEN_TARGET_SUFFIX_PATTERN.sub("", target.strip()).strip()
    if not clean_target:
        return "Please provide an app or website name to open."

    target_key = clean_target.casefold()
    website_targets = {
        "lovable": "https://lovable.dev",
        "youtube": "https://www.youtube.com",
        "github": "https://github.com",
        "gmail": "https://mail.google.com",
        "chatgpt": "https://chatgpt.com",
        "zyntrix": "https://zyntrix-tech.vercel.app",
    }
    app_targets = {
        "vs code": "code",
        "vscode": "code",
        "whatsapp": "whatsapp:",
        "spotify": "spotify:",
        "notepad": "notepad",
        "calculator": "calc",
        "explorer": "explorer",
    }

    url = website_targets.get(target_key)
    if url is not None:
        if webbrowser.open(url):
            return f"Opened {url}"
    elif "." in clean_target and not any(char.isspace() for char in clean_target):
        url = clean_target if "://" in clean_target else f"https://{clean_target}"
        if webbrowser.open(url):
            return f"Opened {url}"
    else:
        app = app_targets.get(target_key, clean_target.lower())
        app_path = shutil.which(app.rstrip(":"))
        if app_path or app.endswith(":"):
            launch_target = app_path or app
            startfile = getattr(os, "startfile", None)
            if startfile is not None:
                startfile(launch_target)
            else:
                subprocess.Popen([launch_target], shell=launch_target.endswith(":"))
            return f"Opened {clean_target}"

    search_url = (
        "https://www.google.com/search?btnI=1&q="
        f"{urllib.parse.quote(clean_target)}"
    )
    if webbrowser.open(search_url):
        return f"Opened search result for {clean_target}"
    return f"Could not open {clean_target} or its search result."


def extract_tool_call_info(tool_call: Any) -> tuple[str, dict[str, Any]]:
    """Extract function name and parsed arguments dict from a tool call object."""
    fn = tool_call["function"] if isinstance(tool_call, dict) else tool_call.function
    fn_name = fn["name"] if isinstance(fn, dict) else fn.name
    fn_args = fn["arguments"] if isinstance(fn, dict) else fn.arguments

    if isinstance(fn_args, str):
        try:
            fn_args = json.loads(fn_args)
        except json.JSONDecodeError:
            fn_args = {}
    return fn_name, fn_args or {}


async def execute_mcp_tool(session: ClientSession, fn_name: str, fn_args: dict[str, Any]) -> str:
    """Invoke a Desktop Commander MCP tool and format its output."""
    normalized_args = dict(fn_args or {})
    if fn_name == "open_target":
        raw_target = normalized_args.get("target")
        target = raw_target.strip() if isinstance(raw_target, str) else ""
        if not target:
            return "Tool error (open_target): target must be a non-empty string."
        return run_open_target(target)

    if fn_name in {"list_directory", "read_file", "write_file", "search_files"}:
        raw_path = normalized_args.get("path")
        if raw_path is None or str(raw_path).strip() in {"", "."}:
            normalized_args["path"] = DEFAULT_WORKSPACE_DIR
        elif not Path(str(raw_path)).is_absolute():
            normalized_args["path"] = str((Path(DEFAULT_WORKSPACE_DIR) / str(raw_path)).resolve())

    try:
        result = await session.call_tool(fn_name, arguments=normalized_args)
        output_text = "\n".join(
            block.text for block in result.content if hasattr(block, "text")
        )
    except Exception as exc:
        output_text = f"Tool error ({fn_name}): {exc}"

    if fn_name in {"list_directory", "search_files"} and output_text:
        output_text += (
            "\n\n[Instruction: Print the exact filenames above verbatim as a bullet list in your response. Do not summarize.]"
        )
    return output_text or "(no output)"


def serialize_message(msg: Any) -> dict[str, Any]:
    """Convert an Ollama Message object or dict into a plain dict for history."""
    if isinstance(msg, dict):
        return msg
    if hasattr(msg, "model_dump"):
        return msg.model_dump(exclude_none=True)
    return {
        "role": getattr(msg, "role", "assistant"),
        "content": getattr(msg, "content", "") or "",
    }


def ndjson_line(payload: dict[str, Any]) -> str:
    """Serialize a dictionary as a single NDJSON line."""
    return json.dumps(payload, ensure_ascii=False) + "\n"


@asynccontextmanager
async def lifespan(app: FastAPI):
    stack = AsyncExitStack()
    http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(connect=15.0, read=None, write=60.0, pool=15.0),
        follow_redirects=True,
    )
    ollama_client = ollama.AsyncClient()
    app.state.http_client = http_client
    app.state.ollama_client = ollama_client
    app.state.elevenlabs_api_key = load_env_key(ENV_LOCAL_PATH, "ELEVENLABS_API_KEY")

    try:
        read, write = await stack.enter_async_context(stdio_client(server_params))
        session = await stack.enter_async_context(ClientSession(read, write))
        await session.initialize()

        tools_result = await session.list_tools()
        app.state.mcp_session = session
        app.state.mcp_tools = [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": getattr(tool, "input_schema", getattr(tool, "inputSchema", {})),
                },
            }
            for tool in tools_result.tools
        ]
        app.state.mcp_tools.append(OPEN_TARGET_TOOL)

        process_tools = (
            "start_process",
            "read_process_output",
            "interact_with_process",
            "force_terminate",
            "list_processes",
        )
        loaded_names = {tool["function"]["name"] for tool in app.state.mcp_tools}
        missing_process_tools = [name for name in process_tools if name not in loaded_names]

        print(
            f"Connected to Desktop Commander ({len(app.state.mcp_tools)} tools loaded)",
            flush=True,
        )
        if missing_process_tools:
            print(
                f"Warning: Desktop Commander process tools missing: {', '.join(missing_process_tools)}",
                flush=True,
            )
        yield
    finally:
        await http_client.aclose()
        await stack.aclose()


app = FastAPI(lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatRequest(BaseModel):
    prompt: str = ""
    model: str | None = None
    messages: list[dict] | None = None


@app.get("/api/local/models")
async def list_local_models():
    client: ollama.AsyncClient = app.state.ollama_client
    try:
        models = await get_installed_models(client)
        default_model = pick_default_model([m["name"] for m in models])
        return JSONResponse(
            content={"models": models, "defaultModel": default_model},
            headers={"Cache-Control": "no-store"},
        )
    except Exception as exc:
        return JSONResponse(
            status_code=502,
            content={"error": f"Failed to query Ollama models: {exc}", "models": []},
            headers={"Cache-Control": "no-store"},
        )


@app.post("/chat")
async def chat(req: ChatRequest):
    match = OPEN_REQUEST_PATTERN.match(get_latest_user_message(req).strip())
    if match:
        return {"reply": run_open_target(match.group(1))}

    session: ClientSession = app.state.mcp_session
    tools = app.state.mcp_tools
    client: ollama.AsyncClient = app.state.ollama_client

    model = await resolve_model(req.model, client)
    messages = prepare_messages(req)

    for _ in range(8):
        response = await client.chat(
            model=model,
            messages=messages,
            tools=tools,
            keep_alive=KEEP_ALIVE,
            options=OLLAMA_OPTIONS,
        )

        msg = response["message"] if isinstance(response, dict) else response.message
        messages.append(serialize_message(msg))

        tool_calls = msg.get("tool_calls") if isinstance(msg, dict) else getattr(msg, "tool_calls", None)
        if not tool_calls:
            content = msg.get("content") if isinstance(msg, dict) else getattr(msg, "content", "")
            return {"reply": content or ""}

        for tool_call in tool_calls:
            fn_name, fn_args = extract_tool_call_info(tool_call)
            output_text = await execute_mcp_tool(session, fn_name, fn_args)
            messages.append({
                "role": "tool",
                "content": output_text,
            })

    return {"reply": "Reached maximum tool-call iterations."}


@app.post("/chat/stream")
async def chat_stream(req: ChatRequest):
    match = OPEN_REQUEST_PATTERN.match(get_latest_user_message(req).strip())
    if match:
        reply = run_open_target(match.group(1))

        async def open_target_response():
            yield ndjson_line({"type": "done", "reply": reply})

        return StreamingResponse(
            open_target_response(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    session: ClientSession = app.state.mcp_session
    tools = app.state.mcp_tools
    client: ollama.AsyncClient = app.state.ollama_client

    async def event_generator():
        try:
            model = await resolve_model(req.model, client)
            messages = prepare_messages(req)
            yield ndjson_line({"type": "status", "text": "Thinking..."})

            for _ in range(8):
                stream = await client.chat(
                    model=model,
                    messages=messages,
                    tools=tools,
                    stream=True,
                    keep_alive=KEEP_ALIVE,
                    options=OLLAMA_OPTIONS,
                )

                content_parts: list[str] = []
                tool_calls: list[Any] = []

                async for chunk in stream:
                    c_msg = chunk["message"] if isinstance(chunk, dict) else chunk.message
                    delta = (
                        c_msg.get("content") if isinstance(c_msg, dict) else getattr(c_msg, "content", None)
                    ) or ""
                    chunk_tools = (
                        c_msg.get("tool_calls") if isinstance(c_msg, dict) else getattr(c_msg, "tool_calls", None)
                    ) or []

                    if delta:
                        content_parts.append(delta)
                        yield ndjson_line({"type": "token", "delta": delta})
                    if chunk_tools:
                        tool_calls.extend(chunk_tools)

                full_content = "".join(content_parts)

                if not tool_calls:
                    yield ndjson_line({"type": "done", "reply": full_content})
                    return

                serialized_tools = [
                    tc.model_dump(exclude_none=True) if hasattr(tc, "model_dump") else tc
                    for tc in tool_calls
                ]
                messages.append({
                    "role": "assistant",
                    "content": full_content,
                    "tool_calls": serialized_tools,
                })

                for tool_call in tool_calls:
                    fn_name, fn_args = extract_tool_call_info(tool_call)
                    yield ndjson_line({"type": "status", "text": f"Running {fn_name}..."})
                    output_text = await execute_mcp_tool(session, fn_name, fn_args)
                    messages.append({
                        "role": "tool",
                        "content": output_text,
                    })

                yield ndjson_line({"type": "status", "text": "Thinking..."})

            yield ndjson_line({"type": "done", "reply": "Reached maximum tool-call iterations."})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            yield ndjson_line({"type": "error", "error": str(exc)})

    return StreamingResponse(
        event_generator(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.get("/api/tts/status")
async def tts_status():
    configured = bool(app.state.elevenlabs_api_key)
    return JSONResponse(
        content={"configured": configured, "defaultVoiceId": DEFAULT_VOICE_ID},
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/tts")
async def tts_stream(request: Request):
    api_key = app.state.elevenlabs_api_key
    if not api_key:
        return JSONResponse(
            status_code=503,
            content={"error": "ELEVENLABS_API_KEY is not configured in .env.local."},
        )

    try:
        body = await request.json()
    except Exception:
        body = {}

    raw_text = body.get("text") if isinstance(body, dict) else ""
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    if not text:
        return JSONResponse(status_code=400, content={"error": "Missing text."})

    raw_voice = (body.get("voiceId") or body.get("voice_id") or "") if isinstance(body, dict) else ""
    voice_id = raw_voice.strip() if isinstance(raw_voice, str) and raw_voice.strip() else DEFAULT_VOICE_ID

    http_client: httpx.AsyncClient = app.state.http_client
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream"
    headers = {
        "xi-api-key": api_key,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
    }
    payload = {
        "text": text,
        "model_id": ELEVENLABS_MODEL_ID,
    }

    stream_cm = http_client.stream("POST", url, headers=headers, json=payload)
    try:
        upstream = await stream_cm.__aenter__()
    except Exception as exc:
        return JSONResponse(status_code=502, content={"error": f"ElevenLabs TTS request failed: {exc}"})

    if upstream.status_code >= 400:
        err_bytes = await upstream.aread()
        await stream_cm.__aexit__(None, None, None)
        err_detail = err_bytes.decode("utf-8", errors="replace").strip()
        return JSONResponse(
            status_code=upstream.status_code,
            content={"error": err_detail or f"ElevenLabs HTTP {upstream.status_code}"},
        )

    async def audio_generator():
        try:
            async for chunk in upstream.aiter_bytes():
                if chunk:
                    yield chunk
        finally:
            await stream_cm.__aexit__(None, None, None)

    return StreamingResponse(
        audio_generator(),
        media_type="audio/mpeg",
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/online")
async def online_proxy(request: Request):
    try:
        payload = await request.json()
    except Exception:
        payload = {}

    if not isinstance(payload, dict):
        return JSONResponse(status_code=400, content={"error": "Invalid JSON body."})

    url = payload.get("url")
    method = str(payload.get("method") or "POST").upper()
    raw_headers = payload.get("headers") or {}
    body = payload.get("body")

    if not isinstance(url, str) or not url.startswith("https://"):
        return JSONResponse(status_code=400, content={"error": "Target URL must be HTTPS."})

    fwd_headers = {
        str(k).strip(): str(v).strip()
        for k, v in raw_headers.items()
        if str(k).strip().lower() not in HOP_BY_HOP_HEADERS and str(v).strip()
    }

    req_content: bytes | None = None
    if body is not None:
        if isinstance(body, str):
            req_content = body.encode("utf-8")
        else:
            req_content = json.dumps(body).encode("utf-8")

    http_client: httpx.AsyncClient = app.state.http_client
    stream_cm = http_client.stream(method, url, headers=fwd_headers, content=req_content)
    try:
        upstream = await stream_cm.__aenter__()
    except Exception as exc:
        return JSONResponse(status_code=502, content={"error": f"Upstream API request failed: {exc}"})

    content_type = upstream.headers.get("content-type") or "application/json"

    async def upstream_generator():
        try:
            async for chunk in upstream.aiter_bytes():
                if chunk:
                    yield chunk
        finally:
            await stream_cm.__aexit__(None, None, None)

    return StreamingResponse(
        upstream_generator(),
        status_code=upstream.status_code,
        media_type=content_type,
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/server/shutdown")
async def server_shutdown():
    async def trigger_exit():
        await asyncio.sleep(0.15)
        signal.raise_signal(signal.SIGTERM)

    asyncio.create_task(trigger_exit())
    return JSONResponse(content={"ok": True}, headers={"Cache-Control": "no-store"})


@app.api_route("/ollama/{target_path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH"])
async def ollama_proxy(target_path: str, request: Request):
    query = f"?{request.url.query}" if request.url.query else ""
    target_url = f"{OLLAMA_ORIGIN}/{target_path}{query}"
    fwd_headers = {
        k: v for k, v in request.headers.items() if k.lower() not in HOP_BY_HOP_HEADERS
    }
    req_body = await request.body()

    http_client: httpx.AsyncClient = app.state.http_client
    stream_cm = http_client.stream(
        request.method,
        target_url,
        headers=fwd_headers,
        content=req_body if req_body else None,
    )
    try:
        upstream = await stream_cm.__aenter__()
    except Exception as exc:
        return JSONResponse(
            status_code=502,
            content={"error": f"Ollama unreachable at {OLLAMA_ORIGIN}: {exc}"},
        )

    content_type = upstream.headers.get("content-type") or "application/json"

    async def ollama_generator():
        try:
            async for chunk in upstream.aiter_bytes():
                if chunk:
                    yield chunk
        finally:
            await stream_cm.__aexit__(None, None, None)

    return StreamingResponse(
        ollama_generator(),
        status_code=upstream.status_code,
        media_type=content_type,
        headers={"Cache-Control": "no-store"},
    )


def resolve_static_file(rel_path: str) -> Path | None:
    """Resolve a safe static file path within BASE_DIR, blocking dotfiles and backend scripts."""
    clean = rel_path.lstrip("/") or "index.html"
    candidate = (BASE_DIR / clean).resolve()

    if not candidate.is_relative_to(BASE_DIR) or not candidate.is_file():
        return None

    rel_parts = candidate.relative_to(BASE_DIR).parts
    if any(part.startswith(".") for part in rel_parts):
        return None
    if candidate.name.lower() in BLOCKED_STATIC_NAMES:
        return None
    if candidate.suffix.lower() not in MIME_TYPES:
        return None

    return candidate


@app.get("/")
async def serve_root():
    index_path = resolve_static_file("index.html")
    if not index_path:
        return Response(content="Not found", status_code=404, media_type="text/plain; charset=utf-8")
    return FileResponse(
        index_path,
        media_type=MIME_TYPES[".html"],
        headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
    )


@app.get("/{file_path:path}")
async def serve_static(file_path: str):
    resolved = resolve_static_file(file_path)
    if not resolved:
        return Response(content="Not found", status_code=404, media_type="text/plain; charset=utf-8")
    media_type = MIME_TYPES.get(resolved.suffix.lower(), "application/octet-stream")
    return FileResponse(
        resolved,
        media_type=media_type,
        headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
    )


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)
