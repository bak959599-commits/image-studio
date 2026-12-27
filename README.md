# Image Studio

自建的多渠道 AI 生图网站：一个网站接入任意多家图片模型，带账号、积分计费、充值、无限画布和管理后台。

```
浏览器 ──> 反向代理 / Cloudflare Tunnel ──> app（网站，127.0.0.1:3180）──> gateway（LiteLLM 聚合网关，仅内部网络）──> 各家生图渠道
```

| 目录 | 内容 | 来源 |
|---|---|---|
| `app/` | 网站：账号、用户组、积分、后台、历史、模板、画布、多模型选择 | 基于 [Canvas Realm Studio](https://github.com/laolin5564/canvas-realm-gpt-image-2-studio)（MIT，提交 8b1d99b）改造，改动见 `app/NOTICE` |
| `gateway/` | 聚合网关：LiteLLM + 渠道目录 + Adobe Firefly / BFL / xAI / fal 适配器 | 自建，基于 LiteLLM 官方镜像（MIT） |
| `deploy/` | 编排文件、部署脚本、冒烟测试 | 自建 |

网站只会说一种协议（OpenAI 图片接口），渠道的广度全部来自网关。新增渠道 = 在网关填密钥，网站后台同步一下模型。

## 功能

- **多模型**：后台维护模型目录，每个模型单独配置能力（文生图、图生图、参考图数量、尺寸、画质），可以从任意 OpenAI 兼容渠道同步。
- **工作台**：会话式生图，文生图和图生图，模板、提示词优化、历史记录、案例中心。
- **无限画布**：把参考图、提示词和生成结果放在一张流程图里（基于 React Flow）。
- **账号与计费**：用户组、月度额度、积分（按张或按实际用量计价）、消费流水。
- **充值**：对接易支付（MD5 签名）自助充值；卡密兑换，带开放接口，方便在发卡平台售卖。两者默认关闭。
- **注册邮箱验证码**：后台填写 SMTP 发信账号后可以开启，默认关闭。
- **站点名称、图标和公告**：后台可以改站点标题、副标题，上传自己的站点图标（标签页、页头和手机主屏幕都会用它）；可以发一条公告（顶部横条或弹窗，可以只给登录用户看，可以设到期时间）。
- **界面**：手机、平板、桌面都适配；七套颜色主题（含深色）。
- **管理后台**：账号、分组、模型与渠道、积分流水、充值订单、卡密、站点设置。

## 快速开始（在服务器上用 Docker）

需要 Docker 和 Docker Compose。

```bash
git clone https://github.com/bak959599-commits/image-studio.git imgsite && cd imgsite/deploy
cp .env.example .env                 # 填 LITELLM_MASTER_KEY、ADMIN_BOOTSTRAP_TOKEN、APP_BASE_URL
cp ../gateway/.env.example gateway.env   # 填你有的渠道的密钥，没填的渠道不会出现
docker compose up -d --build
```

注意两点：

- `deploy/docker-compose.yml` 里，网站容器额外加入了一个名为 `sub2api_sub2api-network` 的外部网络，用来直连同一台服务器上的 [sub2api](https://github.com/Wei-Shaw/sub2api)。**没有 sub2api 的话，把文件里 `sub2api` 网络相关的几行删掉**，否则启动时会提示找不到这个网络。
- 网站只监听本机的 `127.0.0.1:3180`，对外请用带 HTTPS 的反向代理或 Cloudflare Tunnel 转发，并把 `APP_BASE_URL` 设成对外的地址、`SESSION_COOKIE_SECURE` 设为 `true`。

启动后打开网站注册第一个账号，见下面“第一个管理员”。

## 服务器上的位置

以下以装在 `/opt/imgsite` 为例：

- 代码：`/opt/imgsite/{app,gateway,deploy}`
- 数据（数据库、生成的图片）：`/opt/imgsite/deploy/data`，备份这个目录即可
- 配置：`/opt/imgsite/deploy/.env`（站点设置、内部密钥、管理员初始化口令）
- 渠道密钥：`/opt/imgsite/deploy/gateway.env`

这两个配置文件不要提交进仓库。用下面的部署脚本时，它们只在第一次部署时生成，之后不会被覆盖。

## 从自己的电脑部署 / 更新

把 `deploy/deploy.local.env.example` 复制为 `deploy/deploy.local.env`，填上服务器的登录地址和 SSH 密钥（这个文件不进仓库，也不会传到服务器）。然后在项目根目录执行（Windows 上用 Git Bash）：

```bash
bash deploy/deploy.sh all     # 同步代码 -> 冒烟测试 -> 构建并启动正式服务
bash deploy/deploy.sh smoke   # 只同步并跑冒烟测试
bash deploy/deploy.sh up      # 只同步并更新正式服务
```

冒烟测试会在服务器上临时起一套「网站 → 网关 → 模拟上游」，用临时数据跑完注册、同步模型、文生图、改图、充值、卡密、邮箱验证码、权限检查，然后全部清掉，不碰正式数据，也不调用任何真实渠道。冒烟测试不通过时不会切换正式服务。切换之前会自动给数据库留一份快照。

## 接入一个渠道

1. 编辑服务器上的 `deploy/gateway.env`，填上那家的变量（每家需要哪些变量见 `gateway/.env.example` 和 `gateway/README.md`）。
2. 重启网关：`cd /opt/imgsite/deploy && docker compose up -d --force-recreate gateway`
3. 网站后台 → 模型与接口 → 「从渠道同步模型」，勾选要开放的模型并保存。

接入已有的 OpenAI 兼容中转站（如 new-api），用 `COMPAT_<n>_BASE_URL`、`COMPAT_<n>_API_KEY`、`COMPAT_<n>_MODELS` 三个变量，槽位数量不限。

同一台服务器上的 sub2api 不走网关，直接在网站后台加成渠道：后台 → 模型与接口 → 增加渠道，Base URL 填 `http://sub2api:8080/v1`，填上 sub2api 的 API Key 保存，再「从渠道同步模型」。走容器内网直连，不受 Cloudflare 100 秒超时限制。

Adobe Firefly 走官方 Firefly Services API，需要 Adobe 开通的企业凭证（`FIREFLY_CLIENT_ID` / `FIREFLY_CLIENT_SECRET`），默认限速每分钟 4 次。

## 第一个管理员

站点还没有任何账号时，注册第一个账号必须带「初始化口令」（`deploy/.env` 里的 `ADMIN_BOOTSTRAP_TOKEN`），这个账号就是管理员。注册后建议到 后台 → 站点设置 里决定是否开放注册。

## 上线前建议检查

- 管理员使用足够长的随机密码：它同时是修改收款账户、发信账号等敏感设置的确认。
- 开放注册时，考虑开启邮箱验证码，并把默认分组的月度额度设为 0，避免被人批量注册刷额度。
- 开启充值前，确认支付平台的回调能访问到 `https://你的域名/api/pay/notify`（走 Cloudflare 时不要让它被质询拦住），先用最小金额测一笔。
- 支付商户密钥、SMTP 授权码保存在数据库里，数据库和它的备份要当作敏感文件保管。

## 常用运维命令（服务器上）

```bash
cd /opt/imgsite/deploy
docker compose ps                 # 状态
docker compose logs -f app        # 网站日志
docker compose logs -f gateway    # 网关日志（启动时会列出已启用的模型）
docker compose restart app        # 重启网站
```

## 本地开发

网站在 `app/`，需要 Node.js 25 和 Bun 1.3：

```bash
cd app
bun install
bun run dev:all      # 网站 + 生图 worker
bun run typecheck && bun run lint && bun test && bun run test:node
```

更多说明见 `app/README.md` 和 `app/docs/ARCHITECTURE.md`；网关见 `gateway/README.md`。

## 许可证与致谢

本项目以 MIT 许可证发布，见 [LICENSE](LICENSE)。

- 网站部分是 [Canvas Realm Studio](https://github.com/laolin5564/canvas-realm-gpt-image-2-studio)（MIT，Copyright (c) 2026 Laolin）的修改版，上游的版权声明保留在 `app/LICENSE`，改动说明见 `app/NOTICE`。
- 网关基于 [LiteLLM](https://github.com/BerriAI/litellm)。
- 画布使用 [React Flow](https://reactflow.dev)。
- 案例中心的效果库数据（`app/data/external/awesome-gpt-image-2-cases.json`）来自 [awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2)（MIT）。
