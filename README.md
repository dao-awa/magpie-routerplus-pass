# magpie-routerplus-pass

**[English → README.en.md](README.en.md)**

将 **RouterPlus Pass** 接入 [magpie](https://github.com/yetone/magpie) 的 Provider 插件（Provider ID：`routerplus`）。

## 功能特性

- **内置 Pass 模型列表**：写死 RouterPlus Pass 当前官方支持的模型（`deepseek/deepseek-v4.1-flash-1214`，1M 上下文，支持文本+图片输入、工具调用、以及 `none/low/medium/high/xhigh/max` 推理强度）。
- **多种登录方式（覆盖 Clerk 新设备邮箱验证码）**：
  1. **Email & Password（自动获取/创建 Pass Key）**：直连 RouterPlus Clerk 登录；遇到新设备 **Client Trust 邮箱验证码** 时自动触发 Magpie 验证码输入框，输入 6 位码即可完成登录。
  2. **Email code（免密邮箱验证码）**：仅填写邮箱，接收并输入验证码登录。
  3. **Browser session cookie**：粘贴 `app.routerplus.com` 的 `Cookie` 请求头（或 `tm_s` 值），适合 Google OAuth 登录或遇到 Cloudflare 验证的场景。
  4. **API key only**：直接粘贴 `tm_vk_...` 虚拟 Key（仅用于调用模型，无法读取 Pass 月度额度，仅显示预充值余额）。
- **自动检测 / 读取 / 创建 `RouterPlus Pass` Key**：
  - 登录后检查 `GET /console/keys`。
  - 若已存在启用的 `RouterPlus Pass` Key（且支持二次读取），优先选择 `Pass first` 计费模式的 Key 并通过 `POST /console/keys/copy` 读取完整 Key。
  - 若不存在、已禁用或为早期仅显示一次的旧 Key，则自动调用 `POST /console/keys` 创建新的 `RouterPlus Pass` Key。
  - 用量卡片提供 **同步 Pass Key** 按钮，可随时重新同步或补建。
- **Pass 月度额度查询与会话续期**：
  - 由于公开接口 `GET /v1/usage` 仅返回预充值余额（credit），插件通过控制台会话请求 `GET /console/pass` 与 `GET /api/me` 解析 Pass 档位、已用/总额度（兼容 `Under $0.01`、小数及千分位）、首 24 小时可用额度标记（`marker`）、续费/到期日期与预充值余额（`aside: true`，零余额不影响路由）。
  - 利用 Clerk 长效客户端 Cookie 在 7 天 `tm_s` 会话到期前自动续期；即使控制台会话过期，也不会贸然把仍然可用的推理 Key 标记为失效。

## 安装

```sh
# 本地开发目录
magpie plugin add D:\project\mgapie插件\magpie-routerplus-pass

# 发布到 npm 后
magpie plugin add magpie-routerplus-pass
```

登录：

```sh
magpie plugin login routerplus
```

查看额度与测试：

```sh
magpie quota
magpie provider test routerplus
```

## 内置模型

| 模型 ID | 名称 | 上下文 | 最大输出 | 输入模态 | 推理 |
| --- | --- | --- | --- | --- | --- |
| `deepseek/deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash 1214 | 1,040,000 | 943,718 | text, image | 是（`none`/`low`/`medium`/`high`/`xhigh`/`max`） |

## 隐私与安全

- 账号凭据、会话 Cookie 与 `tm_vk_` API Key 仅保存在本机 Magpie 的 `plugin-auth.json`（权限 600）中。
- 向 `api.routerplus.com` 发起的推理请求会剔除宿主标识头、Cookie 等无关头信息，仅携带 `Authorization: Bearer <key>` 与必要的协议/会话亲和头。
- 密码与邮箱验证码不会被持久化保存。

## 可选配置（`magpie plugin options routerplus <json>`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `providerId` | `routerplus` | Provider ID |
| `providerName` | `RouterPlus Pass` | 面板显示名称 |
| `keyName` | `RouterPlus Pass` | 自动查找/创建的 Key 名称 |
| `apiBase` | `https://api.routerplus.com/v1` | 推理 API 地址 |
| `consoleBase` | `https://app.routerplus.com` | 控制台与 Clerk 地址 |
| `userAgent` | 空（不伪造） | 可选自定义 User-Agent |

## 测试

```sh
npm test
```

可选的真实环境联调（通过环境变量传入 Cookie，不落盘任何凭据）：

```powershell
$env:RP_COOKIE = "tm_s=...; __Host-rp_clerk_client=..."
$env:RP_TEST_CHAT = "1"
npm run probe
```
