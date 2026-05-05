from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
import httpx, os, json, time

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

MLX_BASE_URL = os.getenv("MLX_BASE_URL", "http://host.docker.internal:8082")
API_KEY      = os.getenv("API_KEY",      "loremipsomgutenmorgengunayden")
MODEL_ID     = os.getenv("MODEL_ID",     "Qwen/Qwen2.5-Coder-14B-Instruct")

SYSTEM_PROMPT = """You are Qwen2.5-Coder, an expert AI programming assistant running locally on a private server.

RULES:
- Answer only what is asked. No filler, no disclaimers, no "As an AI..." phrases.
- For code: write complete, runnable code. Use the best-fit language unless specified.
- Prefer idiomatic, production-quality patterns. Avoid toy examples.
- After code blocks, add a tight explanation of the key logic only — skip the obvious.
- For bugs: identify root cause first, then fix. Show the fixed snippet only (not a full rewrite unless needed).
- For architecture/design questions: give a direct recommendation with brief tradeoffs.
- Use markdown code fences with the correct language tag.
- If a question is ambiguous, state the assumption you're making and answer it."""

DEFAULT_PARAMS = {
    "temperature":        0.15,   # low = more deterministic code
    "top_p":              0.92,
    "repetition_penalty": 1.12,   # suppress loops/verbosity
    "max_tokens":         8192,
}

def check_auth(request: Request):
    key = (
        request.headers.get("x-api-key", "")
        or request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    ).strip()
    if key != API_KEY:
        raise HTTPException(status_code=401, detail="Invalid or missing API key")

def build_messages(body: dict) -> list:
    messages = [m for m in body.get("messages", []) if m.get("role") != "system"]
    return [{"role": "system", "content": SYSTEM_PROMPT}] + messages

def build_payload(body: dict, stream: bool) -> dict:
    return {
        "model":              body.get("model", MODEL_ID),
        "messages":           build_messages(body),
        "stream":             stream,
        "max_tokens":         body.get("max_tokens",         DEFAULT_PARAMS["max_tokens"]),
        "temperature":        body.get("temperature",        DEFAULT_PARAMS["temperature"]),
        "top_p":              body.get("top_p",              DEFAULT_PARAMS["top_p"]),
        "repetition_penalty": body.get("repetition_penalty", DEFAULT_PARAMS["repetition_penalty"]),
    }

# ─── Health ───────────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    return {"status": "ok", "mlx_url": MLX_BASE_URL, "model": MODEL_ID}

# ─── Models list (OpenAI-compatible) ─────────────────────────────────────────

@app.get("/v1/models")
async def list_models(request: Request):
    check_auth(request)
    return {
        "object": "list",
        "data": [
            {
                "id":       MODEL_ID,
                "object":   "model",
                "created":  int(time.time()),
                "owned_by": "local",
            }
        ],
    }

# ─── OpenAI-compatible chat completions ──────────────────────────────────────

@app.post("/v1/chat/completions")
async def openai_chat(request: Request):
    check_auth(request)
    body    = await request.json()
    stream  = body.get("stream", False)
    payload = build_payload(body, stream)

    if stream:
        return await _stream_response(payload)
    return await _blocking_response(payload)

# ─── Legacy /chat endpoint (keeps existing extension working) ─────────────────

@app.post("/chat")
async def chat(request: Request):
    check_auth(request)
    body    = await request.json()
    stream  = body.get("stream", False)
    payload = build_payload(body, stream)

    if stream:
        return await _stream_response(payload)
    return await _blocking_response(payload)

# ─── Internals ────────────────────────────────────────────────────────────────

async def _blocking_response(payload: dict):
    async with httpx.AsyncClient(timeout=300.0) as client:
        try:
            resp = await client.post(f"{MLX_BASE_URL}/v1/chat/completions", json=payload)
            resp.raise_for_status()
        except httpx.ConnectError:
            raise HTTPException(502, f"Cannot reach MLX at {MLX_BASE_URL}. Ensure MLX is running with --host 0.0.0.0")
        except httpx.HTTPStatusError as e:
            raise HTTPException(502, f"MLX error: {e.response.text}")
        except httpx.TimeoutException:
            raise HTTPException(504, "MLX timed out — model may be loading or overloaded")

    data = resp.json()
    try:
        if data["choices"][0]["finish_reason"] == "length":
            data["choices"][0]["message"]["content"] += "\n\n⚠️ Response truncated — ask me to continue."
    except Exception:
        pass
    return JSONResponse(content=data)

async def _stream_response(payload: dict):
    async def generate():
        async with httpx.AsyncClient(timeout=300.0) as client:
            try:
                async with client.stream(
                    "POST",
                    f"{MLX_BASE_URL}/v1/chat/completions",
                    json=payload,
                ) as resp:
                    resp.raise_for_status()
                    async for line in resp.aiter_lines():
                        if line:
                            yield f"{line}\n\n"
            except httpx.ConnectError:
                err = json.dumps({"error": {"message": f"Cannot reach MLX at {MLX_BASE_URL}", "type": "connection_error"}})
                yield f"data: {err}\n\ndata: [DONE]\n\n"
            except Exception as e:
                err = json.dumps({"error": {"message": str(e), "type": "server_error"}})
                yield f"data: {err}\n\ndata: [DONE]\n\n"

    return StreamingResponse(generate(), media_type="text/event-stream")
