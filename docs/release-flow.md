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

---

## 历史版本

| 版本 | 日期 | 摘要 |
| --- | --- | --- |
| 1.0.0 | 2026-12-24 | 首个 Tauri 版安装包 |
| 1.1.0 / 1.1.1 | 2026-12-25 | 迭代修复 |
| 1.2.0 | 2026-12-25 | 编辑器交互终端、UI 全黑统一、对话导航重做等 |
| 1.2.1 | 2026-12-26 | 终端彩色化（ANSI 保留 + ansi-to-react 渲染 + 红绿灯窗口头 + 退出码着色）、Monaco 中文字体栈、单例锁仅 release 启用 |