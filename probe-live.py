import json, threading, time, urllib.request

BASE = "http://127.0.0.1:8082"
stop = threading.Event()


def get(path):
    try:
        with urllib.request.urlopen(BASE + path, timeout=5) as r:
            return json.loads(r.read().decode(errors="replace"))
    except Exception as e:
        return {"_err": str(e)[:80]}


def poller():
    while not stop.is_set():
        m = get("/metrics")
        s = get("/slots")
        live = (m or {}).get("live") or {}
        slot = (s[0] if isinstance(s, list) and s else {})
        print(f"live: state={live.get('state')} PHASE={live.get('phase')!r} pt={live.get('prompt_tokens')} gen={live.get('generated')} "
              f"| slot: state={slot.get('state')} pt={slot.get('prompt_tokens')} gen={slot.get('generated')} "
              f"ctx_used={slot.get('ctx_used')} reused={slot.get('reused')}", flush=True)
        time.sleep(0.6)


body = {
    "model": "Qwen3.8-Flash-Next-UD-Q4_K_XL",
    "stream": True,
    "stream_options": {"include_usage": True},
    "cache_prompt": True,
    "max_tokens": 120,
    "chat_template_kwargs": {"enable_thinking": False, "preserve_thinking": False},
    "messages": [{"role": "user", "content": "用大约150字介绍一下杭州西湖。"}],
}
req = urllib.request.Request(
    BASE + "/v1/chat/completions",
    data=json.dumps(body).encode(),
    headers={"Content-Type": "application/json"},
)

t = threading.Thread(target=poller, daemon=True)
t.start()
t0 = time.time()
try:
    with urllib.request.urlopen(req, timeout=180) as resp:
        for raw in resp:
            line = raw.decode(errors="replace").strip()
            if line.startswith("data:") and "[DONE]" in line:
                break
except Exception as e:
    print("REQ ERR", e)
print(f"stream done in {time.time()-t0:.1f}s")
time.sleep(1.0)
stop.set()
