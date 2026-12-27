// 部署冒烟测试：只能对一次性的测试环境运行（需要空数据库），会创建管理员、导入模型、生成图片并关闭注册。
//
//   BASE_URL=http://127.0.0.1:3181 ADMIN_BOOTSTRAP_TOKEN=... node scripts/smoke-test.mjs
//
// 可选：
//   MOCK_URL      模拟上游地址，例如 http://127.0.0.1:4010，用于核对上游实际收到的参数
//   MOCK_EPAY_URL 模拟易支付网关（scripts/mock-epay-gateway.mjs）的地址，网站和本脚本都要能访问；
//                 网站的 APP_BASE_URL 要能被它访问。商户号和密钥与它的默认值相同，或用 MOCK_EPAY_PID / MOCK_EPAY_KEY 指定
//   MOCK_SMTP_URL 假的发信服务器（scripts/mock-smtp-server.mjs）的 HTTP 地址，本脚本要能访问；网站用同一个主机名连接它的 SMTP 端口。
//                 密码与它的默认值相同，或用 MOCK_SMTP_PASS 指定
//   MODEL_FILTER  逗号分隔的模型名片段，例如 gpt-image,flux；默认最多选 3 个不同家族的图片模型
import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

const baseUrl = (process.env.BASE_URL ?? "").replace(/\/+$/, "");
const bootstrapToken = process.env.ADMIN_BOOTSTRAP_TOKEN ?? "";
const mockUrl = (process.env.MOCK_URL ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");
const epayUrl = (process.env.MOCK_EPAY_URL ?? "").replace(/\/+$/, "");
// 只用于一次性测试环境，与模拟网关的默认值一致
const epayPid = process.env.MOCK_EPAY_PID || "1001";
const epayKey = process.env.MOCK_EPAY_KEY || "mock-epay-key-0123456789abcdef";
const smtpUrl = (process.env.MOCK_SMTP_URL ?? "").replace(/\/+$/, "");
const smtpPass = process.env.MOCK_SMTP_PASS || "mock-smtp-pass-0123456789";
const filters = (process.env.MODEL_FILTER ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
const generationTimeoutMs = 180_000;
const requestTimeoutMs = 30_000;

if (!baseUrl || !bootstrapToken) {
  console.error("需要设置 BASE_URL 和 ADMIN_BOOTSTRAP_TOKEN");
  process.exit(2);
}

const runId = randomBytes(4).toString("hex");
const password = randomBytes(18).toString("base64url");
const adminEmail = `smoke-${runId}@example.test`;
const timings = [];
const tested = [];
let cookie = "";
let metadataSource = "未同步";
let failures = 0;
let generationDeadline = 0;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** 执行一个步骤并输出一行结果；返回步骤的 value，失败时返回 null */
async function step(name, run) {
  const startedAt = performance.now();
  let result = null;
  let status = "PASS";
  let detail;
  try {
    result = await run();
    detail = result.detail;
  } catch (error) {
    status = "FAIL";
    failures += 1;
    detail = error instanceof Error ? [error.message, error.cause?.code].filter(Boolean).join(" ") : String(error);
  }
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  timings.push(`${name} ${seconds}s`);
  console.log(`${status} ${name} - ${detail.replace(/\s+/g, " ").slice(0, 400)} (${seconds}s)`);
  return result ? result.value ?? true : null;
}

function request(path, { method = "GET", body, auth = true, origin } = {}) {
  const isForm = body instanceof FormData;
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(auth && cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}), // 浏览器会带上；脚本默认不带
      ...(body && !isForm ? { "Content-Type": "application/json" } : {}),
    },
    body: body && !isForm ? JSON.stringify(body) : body,
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
}

async function api(path, options) {
  const response = await request(path, options);
  const setCookie = response.headers.get("set-cookie");
  if (setCookie && options?.auth !== false) {
    cookie = setCookie.split(";")[0];
  }
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** 期望成功的调用 */
async function call(path, options) {
  const { status, body } = await api(path, options);
  assert(status >= 200 && status < 300, `${options?.method ?? "GET"} ${path} -> ${status} ${body?.error ?? ""}`);
  return body;
}

function register(email, token, emailCode) {
  return api("/api/auth/register", {
    method: "POST",
    auth: false,
    body: { email, name: "Smoke Test", password, ...(token ? { bootstrapToken: token } : {}), ...(emailCode === undefined ? {} : { emailCode }) },
  });
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function referencePng(size = 64) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from([230, 120, 40]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "PNG";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "JPEG";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "WebP";
  return null;
}

async function upstreamRequests() {
  if (!mockUrl) {
    return null;
  }
  const response = await fetch(`${mockUrl}/__requests`, { signal: AbortSignal.timeout(requestTimeoutMs) });
  return response.json();
}

/** 尽量指定 1:1，以便同时验证尺寸规则；模型没有方形尺寸时用“不限制” */
function squareOrAuto({ sizeMode, sizes }) {
  const hasSquare = sizes.some((size) => {
    const [width, height] = size.split(/[x:*]/).map(Number);
    return width === height;
  });
  const usesList = sizeMode === "openai" || sizeMode === "aspect_ratio";
  return sizeMode === "none" || (usesList && !hasSquare) ? "auto" : "ecommerce_main_1_1";
}

async function readFunds() {
  const { user } = await call("/api/auth/me");
  assert(user && typeof user.creditBalance === "number", "应用没有返回积分信息，可能是旧版本镜像");
  return { spent: user.monthUsed - user.creditBalance, ...user };
}

/** 价格按画质区分的模型必须指定画质；与页面默认值一致 */
function taskBody(model, body) {
  const needsQuality =
    (model.price.usage || (Object.keys(model.price.cells).length > 0 && model.price.auto === null)) && model.capabilities.qualities.length > 0;
  const { qualities } = model.capabilities;
  return {
    modelId: model.id,
    quantity: 1,
    size: squareOrAuto(model.capabilities),
    ...(needsQuality ? { quality: qualities.includes("medium") ? "medium" : qualities[0] } : {}),
    ...body,
  };
}

async function waitForTask(taskId) {
  while (true) {
    const { task } = await call(`/api/generation-tasks/${taskId}`);
    if (task.status === "succeeded" || task.status === "failed") {
      return task;
    }
    assert(Date.now() < generationDeadline, `等待超时，任务仍为 ${task.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function controlMock(body) {
  return fetch(`${mockUrl}/__control`, { method: "PUT", body: JSON.stringify(body), signal: AbortSignal.timeout(requestTimeoutMs) });
}

/** 创建任务、等待完成，通过应用取回图片校验格式，并核对扣费 */
async function generate(model, body) {
  const fundsBefore = await readFunds();
  const before = (await upstreamRequests())?.length ?? 0;
  const { taskId } = await call("/api/generation-tasks", { method: "POST", body: taskBody(model, body) });
  const task = await waitForTask(taskId);
  assert(task.status === "succeeded", task.errorMessage ?? "任务失败");
  assert(task.images?.length >= 1, `期望至少 1 张图片，实际 ${task.images?.length ?? 0}`);

  const charged = (await readFunds()).spent - fundsBefore.spent;
  assert(task.creditsCharged > 0, "任务没有扣费，请检查模型价格");
  assert(charged === task.creditsCharged, `任务扣费 ${task.creditsCharged}，但账户变动 ${charged}`);

  const { pixelHeight, pixelWidth, url } = task.images[0];
  const response = await request(url);
  assert(response.status === 200, `读取图片返回 ${response.status}`);
  const cacheControl = response.headers.get("cache-control") ?? "";
  assert(/private|no-store/.test(cacheControl) && !/public|s-maxage/.test(cacheControl), `图片缓存头不安全：${cacheControl || "空"}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = imageType(bytes);
  assert(type, `返回内容不是 PNG / JPEG / WebP（${bytes.length} 字节）`);

  const received = (await upstreamRequests())?.slice(before);
  assert(!received || received.length > 0, "模拟上游没有收到请求");
  const upstream = received?.map(({ path, params, images }) => {
    const shown = Object.fromEntries(Object.entries(params).filter(([key]) => key !== "prompt"));
    return `${path} ${JSON.stringify(shown)}${images.length > 0 ? ` 图片×${images.length}` : ""}`;
  });
  return { url, task, detail: `扣费 ${charged}；${type} ${pixelWidth}x${pixelHeight} ${bytes.length} 字节${upstream ? `；上游 ${upstream.join(" | ")}` : ""}` };
}

/** 优先覆盖不同家族，并保证至少有一个支持图生图 */
function chooseModels(models) {
  if (filters.length > 0) {
    return models.filter((model) => filters.some((filter) => model.apiModel.toLowerCase().includes(filter)));
  }
  const families = new Map();
  for (const model of models) {
    const family = model.presetId ?? "unknown";
    if (!families.has(family)) families.set(family, model);
  }
  const known = [...families.values()].sort((left, right) => Number(left.presetId === null) - Number(right.presetId === null));
  const chosen = known.slice(0, 3);
  const editable = known.find((model) => model.capabilities.imageEdit);
  if (editable && !chosen.includes(editable)) {
    chosen[chosen.length - 1] = editable;
  }
  return chosen;
}

function finish() {
  console.log("---");
  console.log(`能力来源：${metadataSource}`);
  console.log(`模型：${tested.join("、") || "无"}`);
  console.log(`耗时：${timings.join("；")}`);
  console.log(failures === 0 ? "RESULT PASS" : `RESULT FAIL（${failures} 项失败）`);
  process.exit(failures === 0 ? 0 : 1);
}

async function epay(path, body) {
  const response = await fetch(`${epayUrl}${path}`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(requestTimeoutMs) });
  const result = await response.json();
  assert(response.ok, `模拟支付网关 ${path} -> ${response.status} ${result.error ?? ""}`);
  return result;
}

/** 生成一张卡密 -> 兑换 -> 余额增加 -> 再兑换被拒；再用接口密钥生成一张并作废。结束后恢复为关闭，余额清零 */
async function testRedeem() {
  await step("redeem code", async () => {
    const before = await readFunds();
    const off = await api("/api/redeem", { method: "POST", body: { code: "ABCDE-23456-FGHJK" } });
    assert(off.status === 403 && off.body.code === "redeem_disabled", `没有开启时兑换返回 ${off.status}`);
    await call("/api/admin/redeem/settings", { method: "PUT", body: { enabled: true } });
    const { batch } = await call("/api/admin/redeem/codes", { method: "POST", body: { credits: 500, quantity: 1, note: "冒烟测试" } });
    const exported = await request("/api/admin/redeem/codes/export", { method: "POST", body: { format: "text", batchId: batch.id } });
    const code = (await exported.text()).trim();
    assert(exported.status === 200 && /^([2-9A-Z]{5}-){4}[2-9A-Z]{5}$/.test(code), `导出返回 ${exported.status}`);
    const { credits } = await call("/api/redeem", { method: "POST", body: { code: ` ${code.toLowerCase().replaceAll("-", " ")} ` } });
    const gained = (await readFunds()).creditBalance - before.creditBalance;
    assert(credits === 500 && gained === 500, `应增加 500，实际 ${gained}`);
    const again = await api("/api/redeem", { method: "POST", body: { code } });
    assert(again.status === 409 && again.body.code === "already_redeemed", `再次兑换返回 ${again.status}`);
    const { entries } = await call("/api/credits/ledger?type=topup&pageSize=10");
    assert(entries.filter((entry) => entry.redeemCodeId).length === 1 && !JSON.stringify(entries).includes(code), "流水不对，或者露出了完整的卡密");
    assert((await readFunds()).creditBalance - before.creditBalance === 500, "再次兑换改变了余额");
    return { detail: "到账 500，再次兑换返回 409" };
  });

  await step("redeem open api", async () => {
    const body = { name: "冒烟测试", dailyCredits: 100, maxCreditsPerCall: 100 };
    const unconfirmed = await api("/api/admin/redeem/keys", { method: "POST", body });
    assert(unconfirmed.status === 403 && unconfirmed.body.code === "password_required", `不输入密码就能创建密钥：${unconfirmed.status}`);
    const { key, secret } = await call("/api/admin/redeem/keys", { method: "POST", body: { ...body, currentPassword: password } });
    const open = async (path, content, authorization) => {
      const response = await fetch(`${baseUrl}/api/open/redeem-codes${path}`, {
        method: "POST", headers: { "content-type": "application/json", ...authorization }, body: JSON.stringify(content), signal: AbortSignal.timeout(requestTimeoutMs),
      });
      return { status: response.status, body: await response.json() };
    };
    const bearer = { authorization: `Bearer ${secret}` };
    const byCookie = await open("", { credits: 60 }, { cookie });
    const order = { credits: 60, requestId: `smoke-${runId}` };
    const [first, retried, over] = [await open("", order, bearer), await open("", order, bearer), await open("", { credits: 60 }, bearer)];
    assert(byCookie.status === 401 && first.status === 201 && over.body.code === "daily_limit_exceeded", `返回 ${byCookie.status} ${first.status} ${over.status}`);
    assert(retried.status === 200 && retried.body.codes[0].code === first.body.codes[0].code, "重试没有得到同一张卡密");
    const [{ code }] = first.body.codes;
    const voided = await open("/void", { code }, bearer);
    const refused = await api("/api/redeem", { method: "POST", body: { code } });
    assert(voided.body.status === "voided" && refused.body.code === "redeem_invalid", `作废后兑换返回 ${refused.status}`);
    await call(`/api/admin/redeem/keys/${key.id}`, { method: "DELETE" });
    assert((await open("/query", { code }, bearer)).status === 401, "删除后密钥仍然可用");
    return { detail: "不认 Cookie；重试得到同一张；超过每日上限被拒绝；作废后不能兑换；删除后密钥失效" };
  });

  await step("redeem cleanup", async () => {
    await call("/api/admin/redeem/settings", { method: "PUT", body: { enabled: false } });
    const { creditBalance, id } = await readFunds();
    if (creditBalance > 0) await call(`/api/admin/users/${id}/credits`, { method: "POST", body: { amount: -creditBalance, note: "冒烟测试：扣回兑换的积分" } });
    assert((await readFunds()).creditBalance === 0, "扣减余额失败");
    return { detail: `已关闭卡密兑换，扣回 ${creditBalance}` };
  });
}

/** 下单 -> 平台通知 -> 只到账一次 -> 伪造的通知被拒绝。结束后恢复为关闭，余额清零 */
async function testRecharge() {
  await step("recharge disabled by default", async () => {
    const { enabled } = await call("/api/recharge/options");
    const { status, body } = await api("/api/recharge/orders", { method: "POST", body: { amount: "10", payType: "alipay" } });
    assert(enabled === false && status === 403 && body.code === "recharge_disabled", `enabled=${enabled}，下单返回 ${status}`);
    return { detail: `403 ${body.error}` };
  });
  if (!epayUrl) {
    console.log("SKIP recharge - 未设置 MOCK_EPAY_URL");
    return;
  }

  const configured = await step("recharge settings", async () => {
    const response = await call("/api/admin/recharge/settings", {
      method: "PUT",
      body: { enabled: true, gatewayUrl: epayUrl, merchantId: epayPid, merchantKey: epayKey, currentPassword: password },
    });
    const unconfirmed = await api("/api/admin/recharge/settings", { method: "PUT", body: { merchantId: "9999" } });
    assert(unconfirmed.status === 403 && unconfirmed.body.code === "password_required", `不输入密码就能改收款账户：${unconfirmed.status}`);
    const readable = JSON.stringify([response, await call("/api/admin/recharge/settings"), await call("/api/recharge/options"), await call("/api/site-settings")]);
    assert(response.settings.merchantKeyConfigured && !readable.includes(epayKey), "接口返回了商户密钥");
    return { value: new URL(response.settings.notifyUrl).origin, detail: `通知地址 ${response.settings.notifyUrl}` };
  });
  if (!configured) return;

  await step("request origin", async () => {
    const body = { email: adminEmail, password };
    const forged = await api("/api/auth/login", { method: "POST", body, auth: false, origin: "https://other-site.example" });
    const planted = await api("/api/recharge/orders", { method: "POST", body: { amount: "1", payType: "alipay" }, origin: "https://other-site.example" });
    const own = await api("/api/auth/login", { method: "POST", body, auth: false, origin: configured });
    assert(forged.status === 403 && planted.status === 403 && own.status === 200, `其他网站 ${forged.status} ${planted.status}，本站 ${own.status}`);
    return { detail: `其他网站发来的登录和下单返回 403，本站 ${configured} 正常` };
  });

  await step("recharge", async () => {
    const before = await readFunds();
    const { order } = await call("/api/recharge/orders", { method: "POST", body: { amount: "12.30", payType: "alipay" } });
    const { orderNo } = order;
    const checkout = await (await fetch(order.payUrl, { signal: AbortSignal.timeout(requestTimeoutMs) })).text();
    assert(checkout.includes("模拟收银台"), `支付网关拒绝了付款地址：${checkout.replace(/<[^>]+>/g, " ").trim()}`);
    assert((await readFunds()).creditBalance === before.creditBalance, "还没有付款余额就变了");

    // 伪造：签名错误、金额不符、别的密钥
    for (const notice of [{ sign: "0".repeat(32) }, { params: { money: "0.01" } }, { key: "not-the-merchant-key" }]) {
      const forged = await epay("/__notify", { orderNo, ...notice });
      assert(!forged.accepted && !/success/i.test(forged.text), `伪造的通知被接受：${JSON.stringify(notice)}`);
    }
    assert((await readFunds()).creditBalance === before.creditBalance, "伪造的通知改变了余额");
    const reasons = async () => (await call("/api/admin/recharge/events")).events.filter((event) => event.orderNo === orderNo).map((event) => event.reason);
    const recorded = await reasons();
    assert(recorded.includes("order_bad_signature") && recorded.includes("amount_mismatch"), `异常通知没有记录：${recorded.join() || "无"}`);

    const { notice, returnUrl } = await epay("/__pay", { orderNo });
    assert(notice.status === 200 && notice.text === "success", `通知返回 ${notice.status} ${notice.text}`);
    // 重复通知、POST 通知和跳回页面同时到达
    const repeated = await Promise.all([epay("/__notify", { orderNo }), epay("/__notify", { orderNo, method: "POST" }), fetch(returnUrl, { redirect: "manual" })]);
    assert(repeated[0].text === "success" && repeated[1].text === "success", "重复的通知没有得到 success");
    assert(repeated[2].status === 303 && repeated[2].headers.get("location") === `/recharge?order=${orderNo}`, `跳回页面返回 ${repeated[2].status}`);
    const credited = (await readFunds()).creditBalance - before.creditBalance;
    assert(credited === 1230 && order.credits === 1230, `应到账 1230，实际 ${credited}`);

    const paid = (await call(`/api/recharge/orders/${orderNo}`)).order;
    const { entries } = await call("/api/credits/ledger?type=topup&pageSize=10");
    assert(paid.status === "paid" && entries.filter((entry) => entry.rechargeOrderNo === orderNo).length === 1, `订单 ${paid.status}，流水不是一条`);
    // 到账后，验签失败的记录不再有意义，自动清除；平台签名过的保留
    assert((await reasons()).join() === "amount_mismatch", "到账后的异常记录不对");
    return { detail: `¥${order.amount} 到账 ${credited}，重复 3 次没有多加，伪造 3 次全部拒绝` };
  });

  await step("recharge without notice", async () => {
    const { order } = await call("/api/recharge/orders", { method: "POST", body: { amount: "1", payType: "wxpay" } });
    await fetch(order.payUrl, { signal: AbortSignal.timeout(requestTimeoutMs) });
    await epay("/__pay", { orderNo: order.orderNo, notify: false });
    const { result } = await call(`/api/recharge/orders/${order.orderNo}/check`, { method: "POST" });
    assert(result === "paid", `主动查单返回 ${result}`);
    return { detail: "通知丢失时，主动查单后到账" };
  });

  // 跳回地址和通知的签名完全相同：钱已经退回之后，把跳回地址改发给通知接口也不能到账
  await step("replayed return address", async () => {
    const before = await readFunds();
    const { order } = await call("/api/recharge/orders", { method: "POST", body: { amount: "3", payType: "alipay" } });
    await fetch(order.payUrl, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const { returnUrl } = await epay("/__pay", { orderNo: order.orderNo, notify: false });
    await epay("/__refund", { orderNo: order.orderNo });
    const response = await request(`/api/pay/notify${new URL(returnUrl).search}`, { auth: false });
    const text = await response.text();
    assert(text === "fail" && (await readFunds()).creditBalance === before.creditBalance, `通知接口返回 ${text}`);
    const { events } = await call("/api/admin/recharge/events?category=action");
    assert(events.some((event) => event.orderNo === order.orderNo && event.reason === "platform_denied"), "没有留下记录");
    return { detail: "平台已退款，重放返回 fail，没有到账" };
  });

  await step("recharge confirm and void", async () => {
    const before = await readFunds();
    const { order } = await call("/api/recharge/orders", { method: "POST", body: { amount: "2", payType: "alipay" } });
    await fetch(order.payUrl, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const path = `/api/admin/recharge/orders/${order.orderNo}`;
    // 平台没有确认付款：不输入密码不能入账，并给出平台的答复
    const body = { tradeNo: "SMOKE-1", merchantOrderNo: order.orderNo };
    const unclear = await api(`${path}/confirm`, { method: "POST", body });
    const claimed = await api(`${path}/confirm`, { method: "POST", body: { ...body, verifiedOnPlatform: true } });
    assert(unclear.status === 409 && unclear.body.code === "cannot_verify" && claimed.body.code === "password_required", `线下核实返回 ${unclear.status} ${unclear.body.code} ${claimed.body.code}`);
    // 先作废、再在平台退款；平台重发的通知不再加积分
    const voided = await call(`${path}/void`, { method: "POST", body: { reason: "冒烟测试" } });
    await epay("/__refund", { orderNo: order.orderNo });
    const late = await epay("/__notify", { orderNo: order.orderNo });
    assert(voided.order.status === "voided" && late.text === "success", `作废后 ${voided.order.status}，通知返回 ${late.text}`);
    assert((await readFunds()).creditBalance === before.creditBalance, "没有付款的订单改变了余额");
    return { detail: "平台没有确认时要求密码；作废后收到付款通知也不入账" };
  });

  // 有的平台只看正文里有没有 success，不看状态码
  await step("notice replies", async () => {
    const replies = [];
    for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", "?sign=x"], ["GET", "/"], ["GET", "/missing"], ["PUT", ""], ["DELETE", ""], ["OPTIONS", ""], ["HEAD", ""], ["GET", "?a=%zz"]]) {
      const response = await request(`/api/pay/notify${path}`, { method, auth: false });
      const text = await response.text();
      assert(!/success/i.test(text), `${method} ${path} 的正文里有 success`);
      replies.push(response.status);
    }
    return { detail: `异常请求返回 ${replies.join(" ")}，正文都没有 success` };
  });

  await step("recharge cleanup", async () => {
    await call("/api/admin/recharge/settings", { method: "PUT", body: { enabled: false, currentPassword: password } });
    const { creditBalance, id } = await readFunds();
    if (creditBalance > 0) await call(`/api/admin/users/${id}/credits`, { method: "POST", body: { amount: -creditBalance, note: "冒烟测试：退款" } });
    assert((await readFunds()).creditBalance === 0, "扣减余额失败");
    return { detail: `已关闭充值，扣回 ${creditBalance}` };
  });
}

/** 默认不要求验证码；填好发信设置、测试成功之后才能开启；收到的验证码只能注册一次。结束后恢复为关闭 */
async function testEmailCode() {
  await step("email code off by default", async () => {
    const { settings } = await call("/api/site-settings");
    const requested = await api("/api/auth/register/code", { method: "POST", auth: false, body: { email: `code-${runId}@example.test` } });
    const { body, status } = await register(`plain-${runId}@example.test`);
    assert(settings.emailCodeRequired === false && requested.status === 400 && requested.body.code === "email_code_disabled", `emailCodeRequired=${settings.emailCodeRequired}，获取验证码返回 ${requested.status}`);
    assert(status === 201, `注册返回 ${status} ${body?.error ?? ""}`);
    return { detail: "注册不要求验证码" };
  });
  if (!smtpUrl) {
    console.log("SKIP email code - 未设置 MOCK_SMTP_URL");
    return;
  }

  const save = (body) => api("/api/admin/mail/settings", { method: "PUT", body: { currentPassword: password, ...body } });
  const saved = await step("mail settings", async () => {
    const { port, user } = await (await fetch(`${smtpUrl}/__info`, { signal: AbortSignal.timeout(requestTimeoutMs) })).json();
    const response = await save({ host: new URL(smtpUrl).hostname, port, encryption: "none", username: user, password: smtpPass, fromEmail: user });
    assert(response.status === 200, `保存返回 ${response.status} ${response.body?.error ?? ""}`);
    const early = await save({ codeRequired: true });
    assert(early.status === 400 && early.body.code === "mail_not_tested", `没有测试就能开启验证码：${early.status}`);
    const { result, settings } = await call("/api/admin/mail/test", { method: "POST", body: { to: adminEmail } });
    assert(result.sent, `测试邮件没有发送成功：${result.reason}`);
    assert(settings.passwordConfigured && !JSON.stringify([response.body, settings]).includes(smtpPass), "接口返回了发信密码");
    const enabled = await save({ codeRequired: true });
    assert(enabled.status === 200, `开启返回 ${enabled.status} ${enabled.body?.error ?? ""}`);
    return { detail: `经 ${settings.host}:${settings.port} 发出测试邮件` };
  });
  if (saved) {
    await step("register with email code", async () => {
      const email = `coded-${runId}@example.test`;
      await call("/api/auth/register/code", { method: "POST", auth: false, body: { email } });
      const { code } = await (await fetch(`${smtpUrl}/__latest?to=${email}`, { signal: AbortSignal.timeout(requestTimeoutMs) })).json();
      const none = await register(email);
      const wrong = await register(email, "", String((Number(code) + 1) % 1_000_000).padStart(6, "0"));
      assert(none.body.code === "email_code_required" && wrong.body.code === "email_code_wrong", `没有验证码 ${none.status} ${none.body.code}，错误的 ${wrong.status} ${wrong.body.code}`);
      const { body, status } = await register(email, "", code);
      assert(status === 201 && body.user.role === "member", `正确的验证码返回 ${status} ${body?.error ?? ""}`);
      return { detail: "没有验证码和验证码错误都被拒绝，正确的注册成功" };
    });
  }
  await step("email code cleanup", async () => {
    await call("/api/admin/mail/settings", { method: "PUT", body: { codeRequired: false } });
    assert((await call("/api/site-settings")).settings.emailCodeRequired === false, "没有关闭");
    return { detail: "已关闭注册验证码" };
  });
}

/** 默认没有公告；管理员保存后，访客在接口和首屏里都能读到；改成“只有登录用户”后，没有登录就拿不到。结束后恢复为关闭 */
async function testNotice() {
  const readNotice = async (auth) => (await call("/api/site-settings", { auth })).notice;
  const loginPage = async () => (await request("/login", { auth: false })).text();
  const save = (body) => call("/api/admin/notice", { method: "PUT", body });
  await step("no notice by default", async () => {
    assert((await readNotice(false)) === null && (await readNotice(true)) === null, "没有设置过却有公告");
    return { detail: "没有公告" };
  });
  await step("notice", async () => {
    const content = `smoke-notice-${runId}`;
    await save({ enabled: true, content });
    assert((await readNotice(false))?.content === content, "没有登录的访客读不到公告");
    assert((await loginPage()).includes(content), "首屏里没有公告");
    await save({ audience: "members" });
    assert((await readNotice(true))?.content === content, "登录用户读不到公告");
    assert((await readNotice(false)) === null && !(await loginPage()).includes(content), "没有登录却拿到了只给登录用户的公告");
    return { detail: "访客能读到；只给登录用户的，没有登录拿不到" };
  });
  await step("notice cleanup", async () => {
    await save({ enabled: false, title: "", content: "", audience: "all" });
    assert((await readNotice(true)) === null, "没有关闭");
    return { detail: "已关闭公告" };
  });
}

/** 默认就有图标，不登录也能读；管理员上传后，图标接口、/favicon.ico 和首屏都换成新的。结束后恢复默认 */
async function testSiteIcon() {
  const readIcon = async (path) => {
    const response = await request(path, { auth: false });
    const [type, cache] = ["content-type", "cache-control"].map((name) => response.headers.get(name) ?? "");
    assert(response.status === 200 && type.startsWith("image/"), `${path} 返回 ${response.status} ${type}`);
    assert(response.headers.get("x-content-type-options") === "nosniff", `${path} 没有 nosniff`);
    return { type, cache, bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const readUrl = async () => (await call("/api/site-settings", { auth: false })).settings.siteIcon;
  const upload = (bytes, type, auth) => {
    const form = new FormData();
    form.append("icon", new File([bytes], "icon", { type }));
    return api("/api/admin/site-icon", { method: "PUT", body: form, auth });
  };
  const original = await step("default site icon", async () => {
    const { custom, url } = await readUrl();
    const [icon, favicon] = [await readIcon(url), await readIcon("/favicon.ico")];
    assert(!custom && icon.bytes.length > 0 && icon.bytes.equals(favicon.bytes), "两个地址的默认图标不一样");
    assert((await (await request("/login", { auth: false })).text()).includes(`<link rel="icon" href="${url}"`), "网页里没有写明图标的地址");
    return { value: url, detail: `${icon.type} ${icon.bytes.length} 字节` };
  });
  if (!original) return;
  await step("custom site icon", async () => {
    const png = referencePng(16);
    const refused = [await upload(png, "image/png", false), await upload("<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml"), await upload("<script>1</script>", "image/png")];
    assert(refused.map(({ status }) => status).join() === "401,400,400" && (await readUrl()).url === original, `没有登录、SVG、假的 PNG 返回 ${refused.map(({ status }) => status).join(" ")}`);
    const { body, status } = await upload(png, "image/png");
    assert(status === 200 && body.icon.custom && body.icon.url !== original, `上传返回 ${status} ${body?.error ?? ""}`);
    const [icon, favicon] = [await readIcon(body.icon.url), await readIcon("/favicon.ico")];
    assert(icon.type === "image/png" && icon.bytes.equals(png) && favicon.bytes.equals(png), "读回来的和上传的不一样");
    assert(icon.cache.includes("immutable") && !favicon.cache.includes("immutable"), `缓存头不对：${icon.cache}；${favicon.cache}`);
    assert((await readUrl()).url === body.icon.url, "站点设置里还是原来的图标");
    return { detail: "没有登录、SVG、假的 PNG 都被拒绝；上传的读回来一致" };
  });
  await step("site icon cleanup", async () => {
    const { icon } = await call("/api/admin/site-icon", { method: "DELETE" });
    assert(!icon.custom && icon.url === original && (await readUrl()).url === original, "没有恢复成默认图标");
    return { detail: "已恢复默认图标" };
  });
}

async function main() {
  await step("health", async () => {
    const { status, body } = await api("/api/health");
    assert(status === 200 && body?.status === "ok", `HTTP ${status} ${JSON.stringify(body)}`);
    return { detail: "ok" };
  });

  const clean = await step("bootstrap required", async () => {
    const { settings } = await call("/api/site-settings");
    assert(settings.bootstrapTokenRequired, "目标不是空数据库，或应用未设置 ADMIN_BOOTSTRAP_TOKEN；为避免误操作已中止");
    return { detail: "空数据库，需要初始化口令" };
  });
  if (!clean) return;

  await step("register without token", async () => {
    const { status, body } = await register(adminEmail);
    assert(status === 403, `期望 403，实际 ${status} ${body?.error ?? ""}`);
    return { detail: "403" };
  });
  await step("register with wrong token", async () => {
    const { status, body } = await register(adminEmail, `wrong-${runId}`);
    assert(status === 403, `期望 403，实际 ${status} ${body?.error ?? ""}`);
    return { detail: "403" };
  });
  const registered = await step("register with right token", async () => {
    const { status, body } = await register(adminEmail, bootstrapToken);
    assert(status === 201, `HTTP ${status} ${body?.error ?? ""}`);
    assert(body.user.role === "admin", `角色为 ${body.user.role}`);
    return { detail: `${adminEmail} 为 admin` };
  });
  if (!registered) return;

  const loggedIn = await step("login", async () => {
    await call("/api/auth/login", { method: "POST", body: { email: adminEmail, password } });
    const { user } = await call("/api/auth/me");
    assert(user?.role === "admin", "登录后会话无效");
    return { detail: "会话有效" };
  });
  if (!loggedIn) return;

  const channel = await step("channel", async () => {
    const { settings } = await call("/api/admin/settings");
    const channels = settings.imageProviderChannels.filter((item) => item.enabled && item.apiKeyConfigured);
    assert(channels.length > 0, "未配置渠道，请检查 IMAGE_API_BASE_URL 和 IMAGE_API_KEY");
    const channel = channels.find((item) => item.builtin) ?? channels[0];
    return { value: channel, detail: `${channel.name}${channel.builtin ? "（内置）" : ""} ${channel.baseUrl}（共 ${channels.length} 个）` };
  });

  let imageUrl = null;
  let testModel = null;
  let usageCandidates = [];
  if (channel) {
    const chosen = await step("sync models", async () => {
      const sync = (body) => call("/api/admin/image-models/sync", { method: "POST", body: { channelId: channel.id, ...body } });
      const { discovered, source } = await sync({});
      metadataSource = source === "model_info" ? "网关 /model/info" : "仅模型名（/v1/models）";
      const wanted = discovered.filter(
        (item) => item.suggested || filters.some((filter) => item.apiModel.toLowerCase().includes(filter)),
      );
      assert(wanted.length > 0, `渠道返回 ${discovered.length} 个模型，但没有识别到图片模型：${discovered.map((item) => item.apiModel).join(", ")}`);
      const { imported } = await sync({ models: wanted.map((item) => item.apiModel) });
      const presets = new Map(wanted.map((item) => [item.apiModel, item.presetId]));
      const { models } = await call("/api/admin/image-models");
      const available = models
        .filter((model) => model.enabled && presets.has(model.apiModel))
        .map((model) => ({ ...model, presetId: presets.get(model.apiModel) ?? null }));
      const selected = chooseModels(available);
      assert(selected.length > 0, `没有模型匹配 MODEL_FILTER=${filters.join(",")}`);
      return {
        value: { selected, available },
        detail: `能力来源：${metadataSource}；发现 ${discovered.length}，导入 ${imported.length}；预设 ${wanted.map((item) => `${item.apiModel}→${item.presetId ?? "默认"}`).join("，")}`,
      };
    });

    if (chosen) {
      testModel = chosen.selected.find((model) => model.capabilities.textToImage) ?? null;
      usageCandidates = chosen.available.filter((model) => model.gateway?.pricing?.tokenModel);
      generationDeadline = Date.now() + generationTimeoutMs;
      for (const model of chosen.selected) {
        if (!model.capabilities.textToImage) continue;
        tested.push(`${model.apiModel}[${model.presetId ?? "默认"}] 文生图`);
        const url = await step(`text-to-image ${model.apiModel}`, async () => {
          const result = await generate(model, { mode: "text_to_image", prompt: "冒烟测试：白色背景上的一个橙色立方体" });
          return { value: result.url, detail: result.detail };
        });
        imageUrl ??= url;
      }

      const editModel = [...chosen.selected, ...chosen.available].find((model) => model.capabilities.imageEdit);
      tested.push(editModel ? `${editModel.apiModel}[${editModel.presetId ?? "默认"}] 图生图` : "图生图未测试");
      const url = await step(`edit ${editModel?.apiModel ?? ""}`.trim(), async () => {
        assert(editModel, "没有支持图生图的模型");
        const form = new FormData();
        form.append("image", new File([referencePng()], "reference.png", { type: "image/png" }));
        const source = await call("/api/source-images", { method: "POST", body: form });
        const result = await generate(editModel, {
          mode: "image_to_image",
          prompt: "冒烟测试：把背景改为蓝色",
          sourceImageId: source.imageId,
        });
        return { value: result.url, detail: result.detail };
      });
      imageUrl = url ?? imageUrl;
    }
  }

  const usageModel = usageCandidates.find((model) => model.capabilities.textToImage);
  if (usageModel) {
    await step(`usage pricing ${usageModel.apiModel}`, async () => {
      const setUsage = (usagePricing) =>
        call("/api/admin/image-models/bulk", { method: "PATCH", body: { ids: [usageModel.id], changes: {}, usagePricing } });
      generationDeadline = Date.now() + generationTimeoutMs;
      await setUsage(true);
      try {
        const model = { ...usageModel, price: { ...usageModel.price, usage: true } };
        const { task } = await generate(model, { mode: "text_to_image", prompt: "冒烟测试：按量计费", resolution: "1024x1024" });
        const { entries } = await call("/api/admin/credits/ledger?pageSize=10");
        const { priceSettings } = await call("/api/admin/image-models");
        const cost = entries.find((entry) => entry.taskId === task.id)?.upstreamCostUsd;
        assert(cost > 0, "没有记录上游成本");
        const expected = Math.ceil(cost * priceSettings.usdCnyRate * priceSettings.priceMarkup * 100 - 1e-9);
        assert(task.usagePriced && task.creditsCharged === Math.min(expected, task.creditsQuoted), `成本 $${cost} 应收 ${expected}，实收 ${task.creditsCharged}`);
        return { detail: `预计 ${task.creditsQuoted}，成本 $${cost}，实收 ${task.creditsCharged}` };
      } finally {
        await setUsage(false);
      }
    });
  } else {
    console.log("SKIP usage pricing - 渠道没有公布 token 公式");
  }

  if (testModel) {
    if (mockUrl) {
      await step("refund on upstream failure", async () => {
        const before = await readFunds();
        await controlMock({ status: 400, message: "forced failure" });
        try {
          const { taskId } = await call("/api/generation-tasks", { method: "POST", body: taskBody(testModel, { mode: "text_to_image", prompt: "冒烟测试：强制失败" }) });
          const reserved = (await readFunds()).spent - before.spent;
          const task = await waitForTask(taskId);
          assert(task.status === "failed", `期望任务失败，实际 ${task.status}`);
          assert((await readFunds()).spent === before.spent, "失败后积分没有全额退回");
          const { entries } = await call("/api/credits/ledger?pageSize=10");
          const refund = entries.find((entry) => entry.taskId === taskId && entry.type === "refund");
          assert(refund?.credits > 0, "消费记录里没有退回流水");
          return { detail: `退回 ${refund.credits}（失败前预扣 ${reserved}）` };
        } finally {
          await controlMock({});
        }
      });
    } else {
      console.log("SKIP refund on upstream failure - 未设置 MOCK_URL");
    }

    await step("insufficient funds", async () => {
      const { creditBalance, groupId, id, name } = await readFunds();
      const setQuota = (monthlyQuota) => call(`/api/admin/users/${id}`, { method: "PUT", body: { name, groupId, monthlyQuota } });
      assert(creditBalance === 0, `测试账号余额应为 0，实际 ${creditBalance}`);
      await setQuota(0);
      try {
        const { status, body } = await api("/api/generation-tasks", { method: "POST", body: taskBody(testModel, { mode: "text_to_image", prompt: "冒烟测试" }) });
        assert(status === 402, `期望 402，实际 ${status} ${body?.error ?? ""}`);
        return { detail: `402 ${body.error}` };
      } finally {
        await setQuota(null);
      }
    });
  }

  await testRecharge();
  await testRedeem();
  await testEmailCode();
  await testNotice();
  await testSiteIcon();

  await step("image optimizer off", async () => {
    // 本站不用 next/image。这个接口不需要登录，历史上多次出过严重漏洞，必须是关着的；
    // 镜像里漏带 next.config.ts 时它会悄悄重新打开
    const response = await fetch(`${baseUrl}/_next/image?url=%2Ffavicon.ico&w=64&q=75`, { signal: AbortSignal.timeout(requestTimeoutMs) });
    assert(response.status === 404, `/_next/image 返回 ${response.status}，应为 404`);
    assert(!response.headers.has("x-powered-by"), "响应头里还带着 x-powered-by");
    return { detail: "图片优化接口返回 404" };
  });

  await step("anonymous image access", async () => {
    assert(imageUrl, "没有可用于测试的图片");
    const response = await request(imageUrl, { auth: false });
    await response.arrayBuffer();
    const cacheControl = response.headers.get("cache-control") ?? "";
    assert(response.status === 401 || response.status === 403, `期望 401/403，实际 ${response.status}`);
    assert(/private|no-store/.test(cacheControl) && !/public|s-maxage/.test(cacheControl), `缓存头不安全：${cacheControl || "空"}`);
    return { detail: `${response.status}，Cache-Control: ${cacheControl}` };
  });

  await step("close registration", async () => {
    await call("/api/admin/settings", { method: "PUT", body: { registrationEnabled: false } });
    const { status, body } = await register(`late-${runId}@example.test`, bootstrapToken);
    assert(status === 403, `期望 403，实际 ${status} ${body?.error ?? ""}`);
    return { detail: `403 ${body.error}` };
  });
}

await main();
finish();
