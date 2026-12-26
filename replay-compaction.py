import re, json, urllib.request, urllib.error, time

path = r"C:\Users\ADMIN\.gemini\antigravity\scratch\lyra-tauri\src-tauri\target\debug\lyra-thinking-body.log"
with open(path, encoding="utf-8", errors="replace") as f:
    content = f.read()

markers = [m.start() for m in re.finditer(r"===== body @ \d+ =====", content)]
compaction_blocks = []
for i, start in enumerate(markers):
    end = markers[i + 1] if i + 1 < len(markers) else len(content)
    block = content[start:end]
    if "runtime_context_compaction" in block:
        compaction_blocks.append((i, block))

print("compaction bodies found:", [idx for idx, _ in compaction_blocks])

for idx, block in compaction_blocks:
    json_start = block.index("{")
    try:
        body = json.loads(block[json_start:])
    except Exception as e:
        print(f"[{idx}] parse error: {e}")
        continue
    msgs = body.get("messages", [])
    model = body.get("model")
    body["stream"] = False
    req = urllib.request.Request(
        "http://127.0.0.1:8081/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=240) as resp:
            status = resp.status
            data = json.loads(resp.read().decode(errors="replace"))
        choice = (data.get("choices") or [{}])[0]
        message = choice.get("message") or {}
        content_out = message.get("content") or ""
        usage = data.get("usage") or {}
        print(f"[{idx}] model={model} msgs={len(msgs)} max_tokens={body.get('max_tokens')} "
              f"-> STATUS {status} finish={choice.get('finish_reason')} "
              f"prompt_tokens={usage.get('prompt_tokens')} completion={usage.get('completion_tokens')} "
              f"content_len={len(content_out)} elapsed={time.time()-t0:.1f}s")
    except urllib.error.HTTPError as e:
        print(f"[{idx}] model={model} msgs={len(msgs)} -> HTTP {e.code}: {e.read().decode(errors='replace')[:300]}")
    except Exception as e:
        print(f"[{idx}] model={model} msgs={len(msgs)} -> ERROR {type(e).__name__}: {str(e)[:200]}")