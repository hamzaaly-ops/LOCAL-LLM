#!/usr/bin/env python3
"""
Run this on your Mac to debug the full chain:
  python debug_gateway.py
"""

import json
import urllib.request
import urllib.error

# ── Config — edit these to match your setup ───────────────────────────────────
MLX_URL     = "http://127.0.0.1:8082"          # direct MLX server (on Mac)
GATEWAY_URL = "http://127.0.0.1:8000"          # Docker gateway (on Mac)
API_KEY     = "loremipsomgutenmorgengunayden"
MODEL       = "mlx-community/lille-130m-instruct-bf16"   # must match what MLX loaded
# ─────────────────────────────────────────────────────────────────────────────

PROMPT = [{"role": "user", "content": "Say hello in one sentence."}]


def post(url, payload, headers=None):
    data = json.dumps(payload).encode()
    req  = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read().decode()
            return r.status, json.loads(body)
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, {"raw": body}
    except Exception as ex:
        return None, {"error": str(ex)}


def extract_text(j):
    if isinstance(j, dict):
        c = j.get("choices", [])
        if c:
            return c[0].get("message", {}).get("content", "")
        return j.get("response") or j.get("content") or j.get("detail") or ""
    return str(j)


print("=" * 60)
print("STEP 1 — MLX server direct check")
print(f"  URL : {MLX_URL}/v1/chat/completions")
print(f"  Model: {MODEL}")

status, resp = post(
    f"{MLX_URL}/v1/chat/completions",
    {"model": MODEL, "messages": PROMPT, "stream": False, "max_tokens": 60},
)

if status is None:
    print(f"  ❌ CANNOT REACH MLX: {resp['error']}")
    print("     → Make sure MLX is running with --host 0.0.0.0 --port 8082")
elif status == 200:
    txt = extract_text(resp)
    print(f"  ✅ MLX OK  (HTTP {status})")
    print(f"  Reply: {txt!r}")
else:
    print(f"  ❌ MLX error HTTP {status}")
    print(f"  Body: {json.dumps(resp, indent=2)}")

print()
print("=" * 60)
print("STEP 2 — Docker gateway check")
print(f"  URL : {GATEWAY_URL}/chat")

status2, resp2 = post(
    f"{GATEWAY_URL}/chat",
    {"model": MODEL, "messages": PROMPT},
    headers={"x-api-key": API_KEY},
)

if status2 is None:
    print(f"  ❌ CANNOT REACH GATEWAY: {resp2['error']}")
    print("     → Is Docker running?  docker ps")
elif status2 == 200:
    txt2 = extract_text(resp2)
    print(f"  ✅ GATEWAY OK  (HTTP {status2})")
    print(f"  Reply: {txt2!r}")
    if not txt2:
        print("  ⚠  Empty reply — response shape:")
        print(f"     {json.dumps(resp2, indent=2)}")
elif status2 == 401:
    print(f"  ❌ Wrong API key (HTTP 401)")
    print(f"     Sent key : {API_KEY}")
elif status2 == 502:
    print(f"  ❌ Gateway can't reach MLX (HTTP 502)")
    print(f"  Detail: {resp2.get('detail', resp2)}")
    print("     → Restart MLX with --host 0.0.0.0 (not 127.0.0.1)")
else:
    print(f"  ❌ Gateway error HTTP {status2}")
    print(f"  Body: {json.dumps(resp2, indent=2)}")

print()
print("=" * 60)
print("STEP 3 — Model name in VS Code extension")
print(f"  Extension default : Qwen/Qwen2.5-Coder-14B-Instruct")
print(f"  Your MLX model   : {MODEL}")
if MODEL != "Qwen/Qwen2.5-Coder-14B-Instruct":
    print("  ⚠  MISMATCH — update VS Code setting:")
    print(f'     qwenCoder.model  →  {MODEL}')
else:
    print("  ✅ Model names match")

print()
print("Done. Fix any ❌ items above, then retry the extension.")
