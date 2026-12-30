# 发布打包流程（Release Flow）

每次发版按以下顺序执行，五步缺一不可：

## 1. 更新版本号

两处必须同步修改，保持一致：

- `package.json` → `"version"`
- `src-tauri/tauri.conf.json` → `"version"`

版本号决定安装包文件名（`Lyra_<version>_x64-setup.exe`）。**不升版本号就打包，产物会与上一版同名同版，无法区分。**

## 2. git 提交

```bat
git add -A
git commit -m "Release <version>: <本轮改动摘要>"
```

## 3. 打包 exe

```bat
npm run dist
```

即 `tauri build`。`tauri.conf.json` 的 `beforeBuildCommand` 会自动先跑 `npm run build`（typecheck + vite build），无需手动前置。

- 产物路径：`src-tauri\target\release\bundle\nsis\Lyra_<version>_x64-setup.exe`
- 耗时约 3–5 分钟（release 全量编译）。
- 注意：`tauri dev` 的 dev 树与 release 构建共享 `src-tauri/target` 目录锁，二者会互相排队，属正常现象。
- 建议后台运行并轮询日志：`npm run dist > build-release.log 2>&1`，看 `Finished 1 bundle at:` 行确认完成。

## 4. push

```bat
git push origin main
```

## 5. 发送完整 exe 路径给用户

把第 3 步产物的**绝对路径**发给用户，例如：

```
C:\Users\ADMIN\.gemini\antigravity\scratch\lyra-tauri\src-tauri\target\release\bundle\nsis\Lyra_1.2.1_x64-setup.exe
```

## 自动更新发布（GitHub 托管）

应用内置 updater 插件：启动时 + 每 60 秒请求
`https://github.com/tao-999/lyra-tauri/releases/latest/download/latest.json`，
发现新版本后标题栏版本号旁出现绿点，点击版本号可下拉安装。

发布带自动更新的版本时，在上述五步之外追加：

### A. 设置签名私钥环境变量

```bat
set TAURI_SIGNING_PRIVATE_KEY=%USERPROFILE%\.tauri\lyra-updater.key.pem
```

私钥为空密码 minisign 密钥对（公钥已写入 `src-tauri/tauri.conf.json` 的
`plugins.updater.pubkey`）。私钥丢失则无法再为新版本签名，务必备份。

### B. 打包（同第 3 步）

`npm run dist` 后除 `Lyra_<version>_x64-setup.exe` 外还会生成同名 `.sig`
签名文件（`createUpdaterArtifacts: true` 已配置）。

### C. 生成 latest.json

在 `src-tauri\target\release\bundle\nsis\` 下生成 `latest.json`：

```json
{
  "version": "<version>",
  "notes": "更新说明",
  "pub_date": "2026-12-30T12:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "url": "https://github.com/tao-999/lyra-tauri/releases/download/v<version>/Lyra_<version>_x64-setup.exe",
      "signature": "<Lyra_<version>_x64-setup.exe.sig 文件的完整内容>"
    }
  }
}
```

- `signature` 填 `.sig` 文件内容（单行 base64），不是路径。
- `version` 必须与 tauri.conf.json 一致且为 SemVer。
- url 指向 Release 附件的下载地址。

### D. 创建 GitHub Release 并上传

```bat
gh release create v<version> src-tauri\target\release\bundle\nsis\Lyra_<version>_x64-setup.exe src-tauri\target\release\bundle\nsis\latest.json --title "v<version>" --notes "更新说明"
```

或手动在 GitHub 网页创建 tag `v<version>` 的 Release，上传两个文件。
`releases/latest/download/latest.json` 端点始终解析到最新 Release，客户端无需改动。

### 增量 vs 完整更新

Tauri updater 原生只支持完整更新（每次下载完整安装包，无二进制 delta）。
Lyra 安装包约 14.5MB，完整下载成本很低，无需额外方案。

---

## 历史版本

| 版本 | 日期 | 摘要 |
| --- | --- | --- |
| 1.0.0 | 2026-12-24 | 首个 Tauri 版安装包 |
| 1.1.0 / 1.1.1 | 2026-12-25 | 迭代修复 |
| 1.2.0 | 2026-12-25 | 编辑器交互终端、UI 全黑统一、对话导航重做等 |
| 1.2.1 | 2026-12-26 | 终端彩色化（ANSI 保留 + ansi-to-react 渲染 + 红绿灯窗口头 + 退出码着色）、Monaco 中文字体栈、单例锁仅 release 启用 |