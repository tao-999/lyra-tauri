$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:8082/v1/chat/completions'
$model = 'Qwen4-35B-A3B-Uncensored-Q8_0-ple-bf16'

function Send-Probe([string]$name, [hashtable]$body) {
  $json = $body | ConvertTo-Json -Depth 10 -Compress
  $tmp = Join-Path $env:TEMP "probe-$name.json"
  [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
  $out = & curl.exe -s --max-time 120 -X POST $url -H 'Content-Type: application/json' --data-binary "@$tmp"
  $timings = ($out | Select-String -Pattern '"timings"' | Select-Object -Last 1).Line
  $usage = ($out | Select-String -Pattern '"prompt_tokens_details"' | Select-Object -Last 1).Line
  $cacheN = if ($timings -match '"cache_n":\s*(\d+)') { $Matches[1] } else { '?' }
  $promptN = if ($timings -match '"prompt_n":\s*(\d+)') { $Matches[1] } else { '?' }
  $cachedTok = if ($usage -match '"cached_tokens":\s*(\d+)') { $Matches[1] } else { '?' }
  Write-Output ("{0,-28} cache_n={1,-6} prompt_n={2,-6} cached_tokens={3}" -f $name, $cacheN, $promptN, $cachedTok)
}

$sys = @{ role='system'; content='You are Lyra, a local assistant. Answer briefly.' }
$u1  = @{ role='user'; content='请用一句话解释什么是提示词缓存。编号 ALPHA-1。' }
$a1  = @{ role='assistant'; content='提示词缓存是复用已计算好的前缀 KV 状态以跳过重复预填充的机制。' }
$u2  = @{ role='user'; content='那它为什么叫 KV 缓存？编号 BRAVO-2。' }
$u1b = @{ role='user'; content='请用一句话解释什么是提示词缓存。编号 ALPHA-2。' }

$base = @{ model=$model; stream=$true; stream_options=@{ include_usage=$true }; max_tokens=8; temperature=0 }

# A: 冷启动 [sys, u1]
Send-Probe 'A-cold' (@{ messages=@($sys,$u1) } + $base)
# B: 前缀超集 [sys, u1, a1, u2]（尾部追加，前缀与 A 逐字节一致）
Send-Probe 'B-prefix-superset' (@{ messages=@($sys,$u1,$a1,$u2) } + $base)
# C: 中间改一字节 [sys, u1b, a1, u2]（u1 编号 ALPHA-1→ALPHA-2）
Send-Probe 'C-middle-changed' (@{ messages=@($sys,$u1b,$a1,$u2) } + $base)
# D: B 重发 + cache_prompt:true（验证参数被接受且仍命中）
Send-Probe 'D-cache-prompt-flag' (@{ messages=@($sys,$u1,$a1,$u2); cache_prompt=$true } + $base)
# E: B 重发不带参数（对照：C 之后 slot 状态已变，看是否还能命中 B 前缀）
Send-Probe 'E-resend-B-plain' (@{ messages=@($sys,$u1,$a1,$u2) } + $base)