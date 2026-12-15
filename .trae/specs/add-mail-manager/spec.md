# 轻邮 Mailite — 跨平台轻量邮箱管理工具 Spec

## Why

现有桌面邮箱客户端普遍较重（Electron 体积大）或配置链路复杂。用户需要一个在 Windows / macOS 上都能直接运行、界面简洁、能快速接入 QQ 邮箱与 Gmail 的轻量邮箱管理工具，完成收信、读信、搜索、发信等日常操作。

## What Changes

- 新增一个本地运行的 Node.js 邮箱服务 + 浏览器单页界面（无需前端构建、无需安装桌面客户端）。
- 支持多账户管理，内置 QQ 邮箱与 Gmail 配置预设，也支持自定义 IMAP/SMTP。
- 支持文件夹浏览、邮件列表分页与搜索、HTML/纯文本阅读、附件下载、已读/未读、星标、移入废件箱。
- 支持写信、回复、附件发送。
- 凭据本地加密存储；服务仅监听 `127.0.0.1`；HTML 邮件消毒并默认阻止远程图片。
- 提供启动脚本、中文错误提示、QQ/Gmail 授权码配置文档与自动化测试。
- 本版本为全新项目，无破坏性变更。

## Impact

- Affected specs: 新增 `mail-manager` 能力。
- Affected code: 全部为新增文件，包括 `package.json`、`src/`、`public/`、`test/`、`README.md`。

## 技术方案

- 运行环境：Node.js >= 20，ESM，npm。
- 依赖：`imapflow`（IMAP）、`nodemailer`（SMTP）、`mailparser`（邮件解析）、`sanitize-html`（HTML 消毒）。前端使用原生 HTML/CSS/ES Modules，无框架、无打包。
- 数据目录（可用 `--data-dir` 覆盖）：
  - macOS：`~/Library/Application Support/mailite`
  - Windows：`%APPDATA%\mailite`
  - Linux（尽力支持）：`$XDG_CONFIG_HOME/mailite` 或 `~/.config/mailite`
- 存储：`config.json`（账户与偏好，权限 0600）与 `key.bin`（AES-256-GCM 随机密钥，权限 0600）。
- 服务：默认 `127.0.0.1:3789`，端口占用时自动递增；启动后按平台自动打开浏览器（支持 `--no-open`、`--port`）。
- API：`/api/accounts`、`/api/accounts/:id/folders`、`/api/accounts/:id/messages`、`/api/accounts/:id/messages/:uid`、`/api/accounts/:id/send` 等 JSON 接口；`public/` 提供静态资源。
- 关键文件：
  - `src/cli.js`：启动参数、打开浏览器、优雅退出。
  - `src/server.js`：HTTP 服务、路由、静态资源、安全响应头。
  - `src/config.js`：跨平台数据目录、加密读写、账户存储。
  - `src/providers.js`：QQ/Gmail/自定义服务商预设与参数校验。
  - `src/mail/service.js`：邮件业务门面（可注入，便于测试）。
  - `src/mail/imap.js`、`src/mail/smtp.js`：协议实现。
  - `src/security.js`：CSRF、HTML 消毒、附件文件名与路径安全。
  - `public/`：三栏布局界面、账户配置、邮件列表/阅读/写信。
  - `test/`：`node:test` 自动化测试。

## ADDED Requirements

### Requirement: 跨平台启动

系统 SHALL 在 Windows 与 macOS 上通过同一条命令启动本地邮箱服务，并自动打开浏览器界面。

#### Scenario: macOS 启动
- **WHEN** 用户在项目目录执行 `npm start`
- **THEN** 服务仅监听 `127.0.0.1`，终端打印访问地址，并自动用默认浏览器打开界面

#### Scenario: Windows 启动
- **WHEN** 用户在 Windows 执行 `npm start`
- **THEN** 使用 Windows 兼容的路径与打开浏览器命令，界面正常加载

#### Scenario: 端口被占用
- **WHEN** 默认端口 3789 已被占用
- **THEN** 自动尝试后续端口并在终端输出实际地址，不崩溃

### Requirement: 账户接入（QQ / Gmail / 自定义）

系统 SHALL 支持添加多个邮箱账户，内置 QQ 邮箱与 Gmail 的服务器预设，并支持自定义 IMAP/SMTP。

#### Scenario: 添加 QQ 邮箱
- **WHEN** 用户选择 QQ 预设，填写邮箱与 IMAP 授权码
- **THEN** 系统使用 `imap.qq.com:993`（SSL）与 `smtp.qq.com:465`（SSL）验证连接，成功后保存账户

#### Scenario: 添加 Gmail
- **WHEN** 用户选择 Gmail 预设，填写邮箱与 Google 应用专用密码
- **THEN** 系统使用 `imap.gmail.com:993`（SSL）与 `smtp.gmail.com:465`（SSL）验证连接，成功后保存账户

#### Scenario: 连接失败
- **WHEN** 授权码错误、IMAP 未开启或网络不可达
- **THEN** 不保存账户，显示中文原因与对应开启指引（QQ 授权码 / Gmail 应用专用密码）

#### Scenario: 自定义服务器
- **WHEN** 用户选择自定义并填写 IMAP/SMTP 主机、端口、加密方式
- **THEN** 系统按填写参数验证并保存

### Requirement: 凭据安全存储

系统 SHALL 将邮箱授权码/密码使用 AES-256-GCM 加密后落盘，密钥与配置文件权限为 0600，且任何 API 响应不得返回明文凭据。

#### Scenario: 保存与读取
- **WHEN** 账户保存后再次启动服务
- **THEN** 能解密凭据并正常连接，界面仅显示脱敏后的账户信息

#### Scenario: 查看配置
- **WHEN** 用户直接打开 `config.json`
- **THEN** 看不到明文授权码，仅能看到加密后的密文与元数据

### Requirement: 文件夹与邮件列表

系统 SHALL 展示账户的 IMAP 文件夹及未读数，并支持邮件列表分页、刷新与搜索。

#### Scenario: 查看收件箱
- **WHEN** 用户选择一个账户并进入收件箱
- **THEN** 按时间倒序显示每页 20 封邮件，包含发件人、主题、摘要、时间与未读状态

#### Scenario: 分页与刷新
- **WHEN** 用户翻页或点击刷新
- **THEN** 列表更新且不清空当前账户选择，加载期间有明确状态提示

#### Scenario: 搜索
- **WHEN** 用户输入关键词搜索
- **THEN** 在当前文件夹内按主题或发件人搜索并展示结果；无结果时显示空状态

#### Scenario: 未读数
- **WHEN** 文件夹列表加载完成
- **THEN** 收件箱等文件夹显示未读数量，切换文件夹后保持可见

### Requirement: 邮件阅读

系统 SHALL 支持阅读纯文本与 HTML 邮件，展示附件，默认阻止远程图片。

#### Scenario: HTML 邮件
- **WHEN** 用户打开一封 HTML 邮件
- **THEN** 正文在隔离样式中渲染，脚本、事件属性、危险链接被移除；远程图片被替换为占位并提示

#### Scenario: 显示图片
- **WHEN** 用户点击“显示远程图片”
- **THEN** 仅当前邮件重新加载并允许图片显示，不改变全局默认

#### Scenario: 附件
- **WHEN** 邮件包含附件
- **THEN** 显示附件名、大小，并可下载；下载响应使用安全的文件名并防止路径穿越

#### Scenario: 标记已读
- **WHEN** 用户打开未读邮件
- **THEN** 该邮件在服务器上标记为已读，列表未读状态同步更新

### Requirement: 邮件操作

系统 SHALL 支持将邮件标记为已读/未读、加星/取消星标、移入废件箱，并从废件箱永久删除。

#### Scenario: 星标与已读切换
- **WHEN** 用户点击星标或已读状态按钮
- **THEN** 服务器标志位更新，界面立即反映并提示成功

#### Scenario: 删除邮件
- **WHEN** 用户在非废件箱点击删除
- **THEN** 邮件移动到服务商废件箱并从当前列表移除

#### Scenario: 永久删除
- **WHEN** 用户在废件箱删除并确认
- **THEN** 邮件被永久删除，操作前有二次确认

### Requirement: 写信与回复

系统 SHALL 支持通过账户 SMTP 发送纯文本邮件，可添加附件，并支持基于原邮件预填回复。

#### Scenario: 发送新邮件
- **WHEN** 用户填写收件人、主题、正文并点击发送
- **THEN** 系统校验必填项后通过 SMTP 发送，成功显示提示并清空表单

#### Scenario: 附件
- **WHEN** 用户添加不超过 3 个、总计不超过 10MB 的附件
- **THEN** 附件随邮件发送；超限时阻止发送并提示原因

#### Scenario: 回复
- **WHEN** 用户在阅读邮件时点击回复
- **THEN** 写信界面预填原发件人、`Re: 原主题` 与引用正文

#### Scenario: 发送失败
- **WHEN** SMTP 认证失败或网络异常
- **THEN** 保留已填写内容，显示中文错误与排查建议，不丢失输入

### Requirement: 本地安全边界

系统 SHALL 仅在回环地址提供服务，并对所有写操作实施 CSRF 防护、对输出实施安全头与消毒处理。

#### Scenario: 外部访问
- **WHEN** 其他机器尝试访问服务端口
- **THEN** 连接被拒绝（服务不监听公网地址）

#### Scenario: 跨站请求
- **WHEN** 请求缺少有效 CSRF 令牌或来源不合法
- **THEN** 服务返回 403，且不执行任何状态变更

#### Scenario: 错误输出
- **WHEN** 后台发生异常
- **THEN** API 返回中文错误摘要，不返回堆栈或凭据；日志不记录明文密码

### Requirement: 界面与体验

系统 SHALL 提供简洁的三栏邮箱界面，并在窄屏下可用。

#### Scenario: 首次使用
- **WHEN** 没有任何账户
- **THEN** 展示 QQ / Gmail 新手引导卡片与添加账户入口，说明授权码获取方式

#### Scenario: 日常使用
- **WHEN** 用户选择账户与文件夹
- **THEN** 左侧账户/文件夹、中间邮件列表、右侧阅读区协同展示，加载与空状态清晰

#### Scenario: 窄屏
- **WHEN** 浏览器宽度较窄
- **THEN** 列表与阅读区切换为单栏，可返回列表，核心操作仍可用

#### Scenario: 错误提示
- **WHEN** 操作失败
- **THEN** 使用中文提示具体原因与下一步建议，界面不白屏

### Requirement: 测试与文档

系统 SHALL 提供可离线运行的自动化测试和完整的本地使用文档。

#### Scenario: 运行测试
- **WHEN** 执行 `npm test`
- **THEN** 全部测试通过，不依赖真实邮箱凭据与外部网络

#### Scenario: 配置 QQ / Gmail
- **WHEN** 用户阅读 README
- **THEN** 能找到开启 IMAP、获取 QQ 授权码、获取 Gmail 应用专用密码、启动与数据目录说明

## REMOVED Requirements

无。

## 非目标（本版本不做）

- Gmail OAuth2 / QQ OAuth 授权流程（v1 使用授权码 / 应用专用密码）。
- 后台常驻同步、新邮件桌面通知、离线邮件缓存。
- 富文本编辑器、签名、联系人自动补全、草稿箱同步。
- 日历、通讯录、规则过滤、多标签管理。
- 安装包制作与自动更新；本版本通过 Node.js 命令启动。
