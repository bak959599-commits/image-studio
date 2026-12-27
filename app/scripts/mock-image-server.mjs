// 本地联调用的 OpenAI-compatible 图片接口模拟服务，不访问任何外部 API。
//   node scripts/mock-image-server.mjs [port]
// 环境变量：
//   MOCK_HOST        监听地址，默认 127.0.0.1；在容器里供其他容器访问时设为 0.0.0.0
//   MOCK_MODEL_INFO  设为 1 或 true 时额外提供 LiteLLM 风格的 GET /model/info（带网关别名和能力元数据），默认关闭
// PUT /__control {"status":500,"message":"..."} 让后续图片请求返回该错误；{"delayMs":2000} 增加延迟；{} 恢复正常。
// GET /__requests 返回收到的生成 / 编辑请求，便于核对实际发送的参数。
import { createServer } from "node:http";
import { crc32, deflateSync } from "node:zlib";

const port = Number(process.argv[2] ?? process.env.PORT ?? 4010);
const models = ["gpt-image-1.5", "gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gemini-3-pro-image", "flux-1.1-pro", "seedream-4.5", "gpt-5.5"];
// 与真实供应商一致：遇到不支持的字段直接报错，用来发现参数泄漏。
const gptImageParams = ["model", "prompt", "n", "size", "quality", "background", "output_format", "image", "image[]"];
const allowedParams = {
  ...Object.fromEntries(models.filter((name) => name.startsWith("gpt-image-2")).map((name) => [name, gptImageParams])),
  "gpt-image-1.5": ["model", "prompt", "n", "size", "quality", "background", "output_format", "image", "image[]"],
  "gemini-3-pro-image": ["model", "prompt", "size", "image", "image[]"],
  "flux-1.1-pro": ["model", "prompt", "size", "seed"],
  "seedream-4.5": ["model", "prompt", "size", "watermark", "image", "image[]"],
};
const host = process.env.MOCK_HOST || "127.0.0.1";
const modelInfoEnabled = ["1", "true"].includes((process.env.MOCK_MODEL_INFO ?? "").toLowerCase());
// 与真实网关公布的公式和单价相同，见 gateway/src/openai_image_cost.py。本文件会被单独挂载到容器里，不能引用其他文件。
const rates = { text: 5, imageIn: 8, imageOut: 30 };
const basePatches = { low: 16, medium: 24, high: 48, xhigh: 64, max: 96 };
const priceSizes = ["1024x1024", "1536x1024", "1024x1536", "2048x2048", "2560x1440", "2880x2880", "3840x2160"];

function tokenModelFor(model) {
  if (!/^gpt-image-2/.test(model)) return null;
  return {
    kind: "gpt_image_patches",
    edge_patches: /^gpt-image-2\.\d/.test(model) ? basePatches : { low: 16, medium: 48, high: 96 },
    pixel_offset: 2_000_000,
    pixel_divisor: 4_000_000,
    ...(model.startsWith("gpt-image-2.6") ? { scale: { low: 4.2, medium: 3.3, high: 1, xhigh: 1, max: 1 } } : {}),
  };
}

/** 单张图片的输出 token；没有指定画质或尺寸时用固定值 */
function imageTokens(model, quality, size) {
  const formula = tokenModelFor(model);
  const longEdge = formula?.edge_patches[quality];
  const [width, height] = /^\d+x\d+$/.test(size ?? "") ? size.split("x").map(Number) : [];
  if (!longEdge || !width) return 1400;
  const exact = longEdge / (Math.max(width, height) / Math.min(width, height));
  const whole = Math.floor(exact);
  const shortEdge = exact - whole === 0.5 ? whole + (whole % 2) : Math.floor(exact + 0.5);
  const tokens = Math.ceil((longEdge * shortEdge * (formula.pixel_offset + width * height)) / formula.pixel_divisor);
  return Math.ceil(tokens * (formula.scale?.[quality] ?? 1));
}

/** 粗略模拟分词：中文约 0.8 token/字，其他约 4 字符 1 个 */
function promptTokens(prompt = "") {
  const wide = (prompt.match(/[\u3000-\u9fff\uff00-\uffef]/g) ?? []).length;
  return 6 + Math.ceil(wide * 0.8 + (prompt.length - wide) / 4);
}

function officialImageModel(model, qualities) {
  return {
    model,
    provider_label: "OpenAI",
    edit: true,
    size_mode: "pixels",
    min_pixels: 655360,
    max_pixels: 8294400,
    max_side: 3840,
    side_multiple: 16,
    max_aspect_ratio: 3,
    max_reference_images: 16,
    qualities: [...qualities, "auto"],
    pricing: {
      currency: "USD",
      input_text_per_mtok: rates.text,
      input_image_per_mtok: rates.imageIn,
      output_image_per_mtok: rates.imageOut,
      per_image: qualities.flatMap((quality) =>
        priceSizes.map((size) => ({ quality, size, usd: Number(((imageTokens(model, quality, size) * rates.imageOut) / 1e6).toFixed(6)) })),
      ),
      token_model: tokenModelFor(model),
    },
  };
}

const allQualities = ["low", "medium", "high", "xhigh", "max"];

// 网关别名 -> 实际模型和元数据；尺寸规则会被严格校验，用来发现换算错误。
const gatewayModels = {
  "openai/gpt-image-2": officialImageModel("gpt-image-2", ["low", "medium", "high"]),
  "openai/gpt-image-2.5-flare": officialImageModel("gpt-image-2.5-flare", allQualities),
  "openai/gpt-image-2.5-sunburst": officialImageModel("gpt-image-2.5-sunburst", allQualities),
  "openai/gpt-image-2.6-flare": officialImageModel("gpt-image-2.6-flare", allQualities),
  "openai/gpt-image-2.6-sunburst": officialImageModel("gpt-image-2.6-sunburst", allQualities),
  "openai/gpt-image-1.5": { model: "gpt-image-1.5", provider_label: "OpenAI", edit: true, size_mode: "pixels", min_pixels: 655360, max_pixels: 8294400 },
  "google/nano-banana-3": { model: "gemini-3-pro-image", provider_label: "Google", edit: true, size_mode: "ratio" },
  "bfl/flux-3.1-image": { model: "flux-1.1-pro", provider_label: "Black Forest Labs", edit: false, size_mode: "pixels", max_pixels: 1056768 },
  "fal/flux-3.1-image": { model: "flux-1.1-pro", provider_label: "fal.ai", edit: false, size_mode: "ignored" },
  "firefly/image5": { model: "flux-1.1-pro", provider_label: "Adobe Firefly", edit: false, size_mode: "list", sizes: ["2048x2048", "2688x1536", "1536x2688"], retires: "2027-06-30" },
  "volcengine/seedream-5.5": { model: "seedream-4.5", provider_label: "火山引擎", edit: true, size_mode: "pixels", min_pixels: 921600 },
  "relay1/seedream-4.5": { model: "seedream-4.5", provider_label: "中转一", edit: true, size_mode: "upstream" },
};

function qualityProblem(rules, quality) {
  return quality === undefined || !rules?.qualities || rules.qualities.includes(quality) ? null : `invalid quality ${quality}`;
}

/** 返回与请求一致的像素，便于核对“实际尺寸” */
function outputSize(size) {
  const [width, height] = /^\d+x\d+$/.test(size ?? "") ? size.split("x").map(Number) : [1024, 1024];
  return width * height <= 9_000_000 ? [width, height] : [1024, 1024];
}

function sizeProblem(rules, size) {
  if (!rules || size === undefined) return null;
  if (rules.size_mode === "ignored") return "size is not supported";
  if (rules.size_mode === "list") return rules.sizes.includes(size) ? null : `size must be one of ${rules.sizes.join(", ")}`;
  const [width, height] = size.split("x").map(Number);
  if (!Number.isInteger(width * height)) return `invalid size ${size}`;
  if (width * height < (rules.min_pixels ?? 0)) return `size ${size} is below ${rules.min_pixels} pixels`;
  if (width * height > (rules.max_pixels ?? Infinity)) return `size ${size} is above ${rules.max_pixels} pixels`;
  return null;
}

const received = [];
let control = {};

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function solidPng(width, height, [red, green, blue]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function send(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

async function readParams(request) {
  const web = new Request("http://mock.local/", {
    method: "POST",
    headers: { "content-type": request.headers["content-type"] ?? "application/json" },
    body: request,
    duplex: "half",
  });
  if (!request.headers["content-type"]?.startsWith("multipart/")) {
    return { params: await web.json(), images: [] };
  }
  const params = {};
  const images = [];
  for (const [key, value] of await web.formData()) {
    if (typeof value === "string") {
      params[key] = value;
    } else {
      images.push({ field: key, name: value.name, type: value.type, bytes: value.size });
    }
  }
  return { params, images };
}

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://mock.local");
  try {
    if (request.method === "GET" && pathname === "/__requests") {
      return send(response, 200, received);
    }
    if (request.method === "PUT" && pathname === "/__control") {
      control = await new Response(request).json();
      return send(response, 200, control);
    }
    if (!request.headers.authorization?.startsWith("Bearer ")) {
      return send(response, 401, { error: { message: "missing api key" } });
    }
    if (modelInfoEnabled && request.method === "GET" && pathname === "/model/info") {
      const data = Object.entries(gatewayModels).map(([alias, { model, ...info }]) => ({
        model_name: alias,
        litellm_params: { model: `openai/${model}` },
        model_info: { id: alias, mode: "image_generation", provider: alias.split("/")[0], ...info },
      }));
      data.push({ model_name: "openai/gpt-5.5", litellm_params: {}, model_info: { mode: "chat" } });
      return send(response, 200, { data });
    }
    if (request.method === "GET" && pathname === "/v1/models") {
      return send(response, 200, { object: "list", data: models.map((id) => ({ id, object: "model", owned_by: "mock" })) });
    }
    if (request.method === "POST" && (pathname === "/v1/images/generations" || pathname === "/v1/images/edits")) {
      const { params, images } = await readParams(request);
      received.push({ path: pathname, params, images });
      const { status, message, delayMs = 0 } = control;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (status) {
        return send(response, status, { error: { message } });
      }
      const rules = modelInfoEnabled ? gatewayModels[params.model] : undefined;
      const upstreamModel = rules?.model ?? params.model;
      const allowed = allowedParams[upstreamModel];
      if (!allowed) {
        return send(response, 404, { error: { message: `model_not_found: ${params.model}` } });
      }
      const unknown = [...Object.keys(params), ...images.map((image) => image.field)].filter((key) => !allowed.includes(key));
      if (unknown.length > 0) {
        return send(response, 400, { error: { message: `Unknown parameter: ${unknown.join(", ")}` } });
      }
      const problem = sizeProblem(rules, params.size) ?? qualityProblem(rules, params.quality);
      if (problem) {
        return send(response, 400, { error: { message: problem } });
      }
      if (pathname.endsWith("/edits") && rules?.edit === false) {
        return send(response, 400, { error: { message: "edits are not supported" } });
      }
      if (pathname.endsWith("/edits") && images.length === 0) {
        return send(response, 400, { error: { message: "image is required" } });
      }
      const color = [40 + models.indexOf(upstreamModel) * 16, 124, images.length > 0 ? 200 : 90];
      const image = solidPng(...outputSize(params.size), color).toString("base64");
      const count = Number(params.n ?? 1);
      const textIn = promptTokens(params.prompt);
      const imageIn = images.length * 1000;
      const imageOut = imageTokens(upstreamModel, params.quality, params.size) * count;
      if (rules?.pricing) {
        response.setHeader("x-litellm-response-cost", String((textIn * rates.text + imageIn * rates.imageIn + imageOut * rates.imageOut) / 1e6));
      }
      return send(response, 200, {
        created: Math.floor(Date.now() / 1000),
        data: Array.from({ length: count }, () => ({ b64_json: image })),
        ...(upstreamModel.startsWith("gpt-image")
          ? {
              usage: {
                input_tokens: textIn + imageIn,
                input_tokens_details: { text_tokens: textIn, image_tokens: imageIn },
                output_tokens: imageOut,
                total_tokens: textIn + imageIn + imageOut, // LiteLLM 的改图接口要求有这个字段
              },
            }
          : {}),
      });
    }
    return send(response, 404, { error: { message: "not found" } });
  } catch (error) {
    return send(response, 500, { error: { message: String(error) } });
  }
});

server.listen(port, host, () =>
  console.log(`mock image server: http://${host}:${port}/v1${modelInfoEnabled ? " (with /model/info)" : ""}`),
);
