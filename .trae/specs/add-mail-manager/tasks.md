# Tasks

- [x] Task 1: 搭建项目骨架与启动链路
  - [x] 创建 `package.json`（name `mailite`、ESM、`start`/`test` 脚本）并声明 `imapflow`、`nodemailer`、`mailparser`、`sanitize-html` 依赖
  - [x] 实现 `src/cli.js`：解析 `--port`、`--data-dir`、`--no-open`，启动服务并按 macOS/Windows 打开浏览器
  - [x] 实现 `src/server.js` 基础 HTTP 服务：静态资源、`/api/health`、127.0.0.1 绑定、端口占用自动递增、优雅退出
  - [x] 创建 `public/index.html` 占位页面，确认 `npm start` 可访问
  - [x] 补充启动参数与健康检查测试

- [x] Task 2: 实现跨平台配置与凭据加密存储
  - [x] 实现 `src/config.js`：按 macOS / Windows / Linux 解析数据目录，支持 `--data-dir` 覆盖
  - [x] 实现 AES-256-GCM 加解密与 `key.bin`、`config.json` 的 0600 权限
  - [x] 实现账户记录的读取、保存、删除与脱敏输出（不返回明文凭据）
  - [x] 补充加解密往返、权限、损坏配置降级处理的测试

- [x] Task 3: 实现服务商预设与账户管理 API
  - [x] 实现 `src/providers.js`：QQ、Gmail 预设与自定义参数校验
  - [x] 实现可注入的账户连接校验（IMAP + SMTP），失败返回中文原因与配置指引
  - [x] 实现 `/api/accounts` 的列表、新增、删除与重新测试接口
  - [x] 使用假连接器补充账户 API 测试（成功、认证失败、参数非法）

- [x] Task 4: 实现 IMAP 邮件能力与 API
  - [x] 实现 `src/mail/imap.js`：文件夹与未读数、分页列表、主题/发件人搜索
  - [x] 实现邮件详情：纯文本/HTML 正文、附件元数据、按 UID 获取
  - [x] 实现已读/未读、星标、移入废件箱、废件箱永久删除、附件下载
  - [x] 实现 `/api/accounts/:id/folders`、`/messages`、`/messages/:uid`、标志位、删除与附件接口
  - [x] 使用假邮件服务补充接口测试（列表、搜索、详情、操作、附件文件名安全）

- [x] Task 5: 实现 SMTP 发信
  - [x] 实现 `src/mail/smtp.js`：纯文本发信、抄送、回复所需头部
  - [x] 支持最多 3 个附件、总计不超过 10MB，并在服务端校验
  - [x] 实现 `/api/accounts/:id/send`，失败返回中文原因并保留前端输入
  - [x] 使用假传输层补充发送成功、超限、认证失败测试

- [x] Task 6: 实现前端界面
  - [x] 搭建三栏布局、基础样式与系统深色模式适配，窄屏切换单栏
  - [x] 实现首次使用引导（QQ / Gmail 卡片）与添加账户弹窗（预设、授权码说明、连接测试）
  - [x] 实现账户/文件夹侧栏、未读徽标、邮件列表分页、刷新与搜索
  - [x] 实现邮件阅读：HTML 安全展示、远程图片按邮件放行、附件下载、已读/星标/删除操作
  - [x] 实现写信/回复弹窗、附件选择与发送反馈、错误提示与加载状态

- [x] Task 7: 安全加固、文档与最终验证
  - [x] 实现 CSRF 令牌、Origin 校验、CSP/安全响应头与 API 错误脱敏
  - [x] 完成 HTML 消毒、远程图片阻止、附件文件名与下载路径安全
  - [x] 编写根目录 `README.md`：启动方式、QQ/Gmail 授权码获取、数据目录、安全边界与限制
  - [x] 运行 `npm test` 修复至全部通过，并按 README 做一次本机启动与静态界面冒烟验证

# Task Dependencies

- Task 2 依赖 Task 1
- Task 3 依赖 Task 2
- Task 4 依赖 Task 3
- Task 5 依赖 Task 3
- Task 6 依赖 Task 4 与 Task 5
- Task 7 依赖 Task 1–6
- Task 4 与 Task 5 可并行
