# ImageStudio 网关

把多家图像生成服务统一成一套 OpenAI Images API。底层是 LiteLLM 代理，固定在 v1.115.0，不需要数据库。

- `POST /v1/images/generations`：JSON，文生图
- `POST /v1/images/edits`：multipart，参考图或改图
- `GET /v1/models`：当前可用的模型
- `GET /model/info`：同一份列表，另带尺寸规则、是否支持改图等信息
- `GET /health/liveliness`：健康检查，不需要密钥，也不会调用任何上游

除健康检查外，请求都要带 `Authorization: Bearer <LITELLM_MASTER_KEY>`。

## 添加一个 Key

1. 把 `.env.example` 复制为 `.env`，填上 `LITELLM_MASTER_KEY`（至少 16 位）。
2. 填上某家服务商的变量。同一组里没有注释掉的变量都要填，缺一个，这家的模型就不会出现。
3. 重启容器。启动日志会列出已启用的模型。

配置文件在每次启动时重新生成，里面只有环境变量的名字，不含密钥。

## 接入 OpenAI 兼容的中转站

每个中转站占一个槽位，编号随意，数量不限：

```dotenv
COMPAT_1_BASE_URL=https://relay.example.com/v1
COMPAT_1_API_KEY=sk-...
COMPAT_1_MODELS=gpt-image-2,banana=gemini-3-pro-image
COMPAT_1_PREFIX=myrelay
```

这会得到 `myrelay/gpt-image-2` 和 `myrelay/banana`，后者发给上游时用的名字是 `gemini-3-pro-image`。

| 变量 | 说明 |
| --- | --- |
| `BASE_URL` | 必填。只写域名时自动补 `/v1` |
| `API_KEY` | 必填 |
| `MODELS` | 必填。逗号分隔，每项是 `名字` 或 `别名=上游名字` |
| `PREFIX` | 默认 `relay<编号>`。填 `none` 则不加前缀 |
| `LABEL` | 给网页显示用的名称 |
| `EDIT` | 留空时由网站按模型名判断是否支持改图；整个中转站都支持填 `true`，都不支持填 `false` |

必填项不全的槽位会被跳过，并在日志里给出警告。重名的模型只保留第一个。

中转站必须提供 Images API。只能通过 `/chat/completions` 出图的中转站不能用这种方式接入。

## 添加模型或服务商

所有模型都在 `catalogue.yaml` 里，字段说明写在文件开头。

**只多加几个模型**，不用改文件，填这些变量即可：`AZURE_IMAGE_DEPLOYMENTS`、`AZURE_AI_EXTRA_MODELS`、`VOLCENGINE_EXTRA_MODELS`、`BYTEPLUS_EXTRA_MODELS`、`FAL_EXTRA_MODELS`、`REPLICATE_EXTRA_MODELS`、`OPENROUTER_EXTRA_MODELS`。

**长期加入目录**，在对应服务商的 `models` 下加一行：

```yaml
- {alias: 新模型, model: openai/vendor-model-name, edit: true}
```

**新增服务商**，照着现有条目写一段 `id`、`label`、`requires`、`env_params`、`info`、`models`，再把变量写进 `.env.example`。然后运行测试，它会检查 LiteLLM 是否真的支持这个模型，以及变量有没有写进文档。

改完后要重新构建镜像。

### 自带的适配器

| 前缀 | 原因 |
| --- | --- |
| `firefly/` | LiteLLM 不支持 Adobe Firefly |
| `bfl_direct/` | LiteLLM 只认识 FLUX.1 时代的接口，不支持 FLUX.2、3、3.1 |
| `xai_direct/` | xAI 不接受 `size`，改图接口只收 JSON |
| `fal_direct/` | LiteLLM 对 fal 的新模型会请求错误的地址 |

## Adobe Firefly

**开通条件**：需要 Adobe 企业合约中的 Firefly Services 权限。个人版 Firefly 或 Creative Cloud 订阅不包含这个 API。在 Adobe Developer Console 建项目，添加 Firefly API，选择 OAuth Server-to-Server 凭据，得到 Client ID 和 Client Secret。

**限额**：Adobe 默认每个组织每分钟 4 次、每天 9000 次，提高限额要找 Adobe 客户经理。网关会排队，提高后请同步修改 `FIREFLY_RPM`。限流器在进程内存里，所以只能运行一个网关容器、一个 worker。

**行为**：

- `image5`：每个请求只出一张图，`n=3` 会占用 3 次额度。提示词最多 1500 字符。改图是按提示词修改原图。
- `image4-ultra` 和 `image4-standard`：一次最多 4 张。提示词最多 1024 字符。没有改图功能，传入的图只作为风格参考。
- 参考图只收一张，PNG、JPEG 或 WebP，不超过 10 MB。上传也计入限额，这是保守假设，Adobe 没有说明。
- `size` 会换算成最接近的比例：1:1、4:3、3:4、16:9、9:16。

**尚未用真实账号验证**。Adobe 的文档自相矛盾：Image5 迁移指南说 `aspectRatio`、`modelId`、`modelSpecificPayload` 已移除，API 参考和功能指南却仍在使用。这里以 API 参考为准。如果真实请求返回 422，要改的是 `src/firefly_adaptor.py` 顶部的常量和 `_v4_body()`。

## 分辨率、画质与定价数据

`GET /model/info` 的 `model_info` 除了 `edit`、`size_mode` 以外，还可能带下面这些字段。服务商没有写明的就不提供。

| 字段 | 含义 |
| --- | --- |
| `sizes` | 只接受固定尺寸时的完整列表 |
| `min_pixels`、`max_pixels`、`max_side`、`side_multiple`、`max_aspect_ratio` | 可自定义尺寸时的限制 |
| `qualities` | 可用的 `quality` 值 |
| `max_reference_images` | 改图时最多几张参考图 |
| `pricing` | 官方单价（美元/百万 token），以及 `per_image`：各画质和尺寸的单张估价；`token_model`：任意尺寸的输出 token 公式 |

OpenAI 的 `per_image` 和 `token_model` 都来自 `src/openai_image_cost.py`，公式取自 OpenAI 官方文档里的计算器。它只含输出图片的费用，不含提示词和参考图。`auto` 的画质或尺寸由模型自行决定，无法预先估价。

`token_model` 让网站可以给任意尺寸精确报价，不必内置厂商常数：

```json
{
  "kind": "gpt_image_patches",
  "edge_patches": {"low": 16, "medium": 24, "high": 48, "xhigh": 64, "max": 96},
  "pixel_offset": 2000000,
  "pixel_divisor": 4000000,
  "scale": {"low": 4.2, "medium": 3.3, "high": 1, "xhigh": 1, "max": 1}
}
```

- 长边 = `edge_patches[画质]`，短边 = 长边 ÷ 宽高比，四舍五入，恰好一半时取偶数
- token = ⌈长边 × 短边 × (`pixel_offset` + 宽 × 高) ÷ `pixel_divisor`⌉，再乘 `scale[画质]` 并向上取整；没有 `scale` 时按 1

`kind` 表示算法本身，规则有变时必须换新的名字。网关和网站用同一份数据测试：`tests/token_vectors.json`，里面有官方表格和真实账单的 token 数。

OpenAI 调价时改 `catalogue.yaml` 里的单价。测试会核对它与 LiteLLM 的单价是否一致。

### 每次请求的实际成本

上游返回用量时，响应正文带 `usage`，响应头带 `x-litellm-response-cost`，单位是美元，是整个请求的总价。

- 没有这个响应头，或值为 0，都表示“成本未知”，不是免费。
- `firefly`、`bfl`、`xai`、`fal` 不提供成本，`usage` 全为 0。
- 中转站的值不可信：模型名与官方相同时，LiteLLM 按官方价计算，不是你付给中转站的价格；名字不认识时没有这个响应头。

## 需要知道的限制

- 失败的请求默认不重试，因为超时的图片可能已经计费。
- 不支持的参数会被悄悄丢弃，不会报错。
- 返回的图片可能是 `b64_json`，也可能是会过期的 `url`，取决于服务商。
- Recraft 改图默认强度 0.2，改动很小。需要更大改动时传 `strength`（0 到 1）。
- OpenRouter 的 Gemini 系列走聊天接口，`quality: high` 会变成 4K，费用更高。
- Seedream 默认会加“AI 生成”水印，这里已关闭。是否需要标识请按当地法规判断。
- LiteLLM 启动时会从 GitHub 下载最新价格表，失败则用内置版本。网络不通时可设 `LITELLM_LOCAL_MODEL_COST_MAP=True`。

2026-12-23 查证后没有收录：Stability AI 官方接口（图像 API 已于 2026-12-10 关闭，部分模型仍可通过 Bedrock 使用）、Together AI（不再提供无服务器图像模型）、Google Imagen、DALL·E 和 Nova Canvas。

## 测试

```powershell
uv venv --python 3.13 .venv
uv pip install --python .venv\Scripts\python.exe "litellm[proxy]==1.115.0" pytest pytest-asyncio
.venv\Scripts\python.exe -m pytest -W ignore
```

测试会启动真正的 LiteLLM 代理，所有上游都是本地模拟，不会产生费用。

升级 LiteLLM 时，同时改 `Dockerfile` 的标签和摘要、`pyproject.toml` 的版本号，再跑一遍测试。
