import re

path = r"src-tauri\target\debug\lyra-thinking-body.log"
content = open(path, encoding="utf-8", errors="replace").read()
marks = [m.start() for m in re.finditer(r"===== body @ (\d+) =====", content)]
blocks = [content[s:e] for s, e in zip(marks, marks[1:] + [len(content)])]

compacted = [b for b in blocks if "compacted_context_epoch" in b]
print("bodies containing compacted_context_epoch:", len(compacted))
b = compacted[-1]

m = re.search(r'"content": "(<compacted_context_epoch.*?)",\n\s*"role": "user"', b, re.S)
summary = m.group(1) if m else ""
print("summary message chars:", len(summary))
print("approx tokens (CJK ~0.75/char):", int(len(summary) * 0.75))
print("--- head 1200 chars ---")
print(summary[:1200].replace("\\n", "\n"))
print("--- tail 400 chars ---")
print(summary[-400:].replace("\\n", "\n"))
