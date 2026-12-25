<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/mailite-dark.png">
    <img src="docs/images/mailite-light.png" alt="轻邮 Mailite，左侧切换账号，中间浏览邮件，右侧阅读正文" width="100%">
  </picture>
</p>

<h1 align="center">轻邮 Mailite</h1>

<p align="center">
  在一个窗口里收发 Gmail、QQ 邮箱、网易 163、126 邮箱和其他 IMAP 邮箱的邮件。<br>
  轻邮在你的电脑上运行，直接连接邮箱服务商，无需注册额外账号。
</p>

<p align="center">
  <strong><a href="https://github.com/astadon/mailite/releases/latest/download/Mailite_x64-setup.exe">下载 Windows 版 · x64</a></strong>
  &nbsp; · &nbsp; <strong><a href="https://github.com/astadon/mailite/releases/download/v0.4.4/Mailite_0.4.4_aarch64.dmg">下载 macOS 版 · Apple Silicon</a></strong>
  &nbsp; · &nbsp; <a href="https://github.com/astadon/mailite/releases">版本记录</a>
  &nbsp; · &nbsp; <a href="docs/guide.md">使用与开发指南</a>
  &nbsp; · &nbsp; <a href="LICENSE">MIT License</a>
</p>

## 日常收发

- **切换账号**　点一下侧栏里的邮箱即可切换。再次访问时优先展示缓存的首页，后台同步新邮件和已读状态。Gmail 标签单独加载。
- **离线阅读**　默认在本机加密缓存目录、列表和近期正文。常见邮件按需下载附件。切回文件夹时可继续上次阅读。
- **查找邮件**　在当前文件夹按主题、发件人或收件人搜索。高级搜索可组合收件日期、未读和星标。「有附件」按已加载的邮件筛选。
- **集中处理**　每次最多选择 100 封邮件，批量标记、加星、移动或删除。支持预览图片和文本附件，也可以下载原始 `.eml` 文件。
- **写信和回复**　支持纯文本、独立签名、最近联系人补全、抄送、密送和全部回复。最多添加 3 个附件，总计不超过 10 MB。

[查看浅色界面](docs/images/mailite-light.png) · [查看深色界面](docs/images/mailite-dark.png)　截图使用模拟账号和邮件，主题跟随系统。

## 安装

### macOS 桌面版

1. 从 [GitHub Releases](https://github.com/astadon/mailite/releases/latest) 下载 DMG 和同名的 `.sha256` 校验文件。当前安装包适用于 Apple Silicon，无需安装 Node.js。
2. 在下载目录运行 `shasum -a 256 -c Mailite_0.4.4_aarch64.dmg.sha256`，确认结果为 `OK`。
3. 打开 DMG，将 Mailite 拖入「应用程序」。

> 当前版本使用本地临时签名，未经 Apple 公证。macOS 可能阻止首次打开。请核对来源和校验值，或选择从源码运行。

### Windows 桌面版

面向 Windows 10/11 x64。此版本在 macOS 上交叉编译，尚未完成 Windows 实机验证。请从 [最新发布页](https://github.com/astadon/mailite/releases/latest) 下载安装包与校验文件，核对 SHA-256 后运行 `Mailite_x64-setup.exe`，按提示为当前用户安装。安装包内含邮件服务，无需另装 Node.js。缺少 Microsoft Edge WebView2 运行时的电脑需要联网完成安装。

账户配置和密钥保存在 `%APPDATA%\mailite`。请勿把该目录作为问题附件上传。当前安装包未使用 Windows 代码签名证书，首次运行可能出现未知发布者提示。

### 应用内更新

0.2.6 及更早版本需手动安装一次当前版本。发现新版本后，点击左侧栏底部的「更新到 v…」可查看更新说明、下载并安装。也可以在「设置 → 关于轻邮」手动检查更新。

### 从源码运行

适用于 macOS 和 Windows，Linux 也可尝试。请先安装 Git、稳定版 Rust、Tauri 2 系统依赖和 Node.js 22 或 24 LTS。

```bash
git clone https://github.com/astadon/mailite.git mailite
cd mailite
npm ci
npm start
```

浏览器会自动打开本机页面，默认地址为 `http://127.0.0.1:3789`。如果端口被占用，以终端输出为准。按 `Ctrl+C` 停止服务。

## 添加第一个邮箱

点击侧栏的「添加」，选择邮箱类型，填写地址和凭据，再测试连接并保存。

| 邮箱 | 所需凭据 | 配置帮助 |
| --- | --- | --- |
| Gmail | 开启两步验证后生成的应用专用密码 | [创建应用专用密码](https://myaccount.google.com/apppasswords) |
| 网易 163 邮箱 | 开启 IMAP/SMTP 后生成的客户端授权码 | [配置步骤](docs/guide.md#配置网易-163-邮箱) |
| 网易 126 邮箱 | 开启 IMAP/SMTP 后生成的客户端授权码 | [配置步骤](docs/guide.md#配置网易-126-邮箱) |
| QQ 邮箱 | 在网页版设置中开启 IMAP/SMTP 后生成的授权码 | [配置步骤](docs/guide.md#配置-qq-邮箱) |
| 自定义邮箱 | 服务商提供的凭据、IMAP 和 SMTP 主机、端口及加密设置 | [账户设置](docs/guide.md#1-添加与编辑账户) |

当前不支持 OAuth。如果组织禁止应用专用密码，Gmail 账户可能无法接入。

## 个性化设置

点击顶栏齿轮，或按 macOS 的 `⌘ + ,`、Windows 的 `Ctrl + ,`。修改会自动保存到本机。可设置启动账号、界面主题、阅读窗格、签名、已读方式、通知和快捷键。网络与性能页可以只给 Gmail 配置代理，并单独检测每个账号的 IMAP 和 SMTP 连接。详见[设置指南](docs/guide.md#设置)。

## 常用快捷键

| 快捷键 | 操作 | 快捷键 | 操作 |
| --- | --- | --- | --- |
| `/` | 搜索 | `C` | 写信 |
| `J` / `K` | 下一封 / 上一封 | `R` / `A` | 回复 / 全部回复 |
| `Enter` | 打开邮件 | `F` | 转发 |
| `S` | 切换星标 | `?` | 全部快捷键 |

## 隐私和数据

- 本地服务只监听 `127.0.0.1`。邮箱凭据通过 AES-256-GCM 加密保存。密钥与配置位于[同一数据目录](docs/guide.md#数据目录)，能读取密钥和相应文件的人可以解密凭据及邮件缓存。可在「设置 → 网络与性能」关闭本地缓存，或在「隐私与数据」按账号清除。
- 默认自动请求远程图片，图片服务方可能获知打开时间和 IP 地址。可在「设置 → 阅读与操作」关闭，按需单次加载。最近联系人保存在本机浏览器或 WebView 中。
- 写信内容不会自动保存为本地草稿。退出应用后不会继续轮询邮箱。

## 开发与贡献

```bash
npm test              # 离线单元测试与 API 测试
npm run test:ui       # 使用本机 Chrome 和模拟邮箱运行界面回归
npm run desktop:build # 按当前平台打包，需 Rust、Tauri CLI 2
npm run desktop:windows # Windows x64 安装包（NSIS）
```

在 Windows 上构建时，请安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载、Windows SDK 和 Rust MSVC 工具链，执行 `npm ci` 后运行 `npm run desktop:windows`。安装包位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。

欢迎通过 [Issues](https://github.com/astadon/mailite/issues) 提交问题或建议。请附上系统、版本和复现步骤，隐去邮箱地址、邮件正文、授权码和登录链接。提交代码前可[启用本地隐私检查](docs/guide.md#提交前隐私检查)。

## 许可证

[MIT](LICENSE) © 2026 astadon
