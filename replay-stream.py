import re, json, urllib.request, urllib.error, time, sys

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

# 取最后一个压缩 body，用 stream:true 重放（与真实执行一致）
idx, block = compaction_blocks[-1]
json_start = block.index("{")
body = json.loads(block[json_start:])
body["stream"] = True
body["stream_options"] = {"include_usage": True}
print(f"replaying body [{idx}] with stream=True, msgs={len(body.get('messages', []))}, max_tokens={body.get('max_tokens')}")

req = urllib.request.Request(
    "http://127.0.0.1:8081/v1/chat/completions",
    data=json.dumps(body).encode(),
    headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
)
t0 = time.time()
first_byte = None
chunk_count = 0
raw_head = []
try:
    with urllib.request.urlopen(req, timeout=240) as resp:
        print(f"STATUS {resp.status}")
        for raw in resp:
            if first_byte is None:
                first_byte = time.time() - t0
                print(f"first byte at {first_byte:.2f}s")
            line = raw.decode(errors="replace").rstrip()
            if line:
                chunk_count += 1
                if len(raw_head) < 6:
                    raw_head.append(line[:300])
            if line.startswith("data:") and "[DONE]" in line:
                print(f"[DONE] at {time.time()-t0:.2f}s, total chunks={chunk_count}")
                break
except urllib.error.HTTPError as e:
    print(f"HTTP {e.code}: {e.read().decode(errors='replace')[:400]}")
except Exception as e:
    print(f"ERROR {type(e).__name__}: {str(e)[:300]}")

print("--- first raw lines ---")
for h in raw_head:
    print(h)
print(f"total elapsed {time.time()-t0:.2f}s, chunks={chunk_count}")