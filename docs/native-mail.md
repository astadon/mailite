# Rust 邮件服务

桌面版仅在 Tauri 主进程内启动 Rust 服务。没有 Bun 子进程、旧版切换开关或自动回退。浏览器开发命令 `npm start` 通过 Cargo 启动同一服务。Node 用于开发脚本与测试，`test-support/` 中的旧接口用于兼容性对照和模拟测试。

首次启动前请完全退出以前的轻邮版本。应用沿用原有的配置、密钥和 SQLite 缓存，应用包不含账号数据。配置损坏或密钥缺失时会停止启动并保留原文件。请勿移除 key.bin。

## 构建和验证

```sh
npm ci
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm test
npm run test:ui
npm run desktop:build -- --app-only
```

最后一条命令仅构建 macOS 应用。使用 `npm run desktop:build` 构建完整安装包。Windows 使用 `npm run desktop:windows`。

可在临时数据目录中验证前端与 Rust 服务。先运行 `npm start -- --no-open --data-dir "$(mktemp -d)"`，然后在另一个终端运行 `MAILITE_NATIVE_UI=1 node scripts/check-native.mjs 3789`，端口以实际启动日志为准。设置 `MAILITE_UI_BROWSER=webkit` 可使用已安装的 Playwright WebKit。

收发信要求 TLS 或 STARTTLS。未检测到所选系统代理时会提示修改设置。移动优先使用 MOVE，缺少 MOVE 时仅对支持 UIDPLUS 的服务器进行指定 UID 的复制和清理。永久删除也要求 UIDPLUS，以免清除其他客户端标记的邮件。
