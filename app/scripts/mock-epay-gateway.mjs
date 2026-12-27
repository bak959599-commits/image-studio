// 本地模拟的易支付网关（彩虹易支付 V1 / MD5），用于联调和测试，不会产生真实付款。
//
//   node scripts/mock-epay-gateway.mjs [端口，默认 4020]
//
// 后台「支付设置」：网关地址填 http://127.0.0.1:4020，商户号和密钥见下方默认值，可用环境变量修改：
//   MOCK_EPAY_PID、MOCK_EPAY_KEY、MOCK_HOST（默认 127.0.0.1）
//   MOCK_EPAY_LEGACY=1 模拟 2020 年的旧版：每打开一次付款链接就新建一条记录，按商户订单号查单只返回最早那条
//
// 行为按公开的彩虹易支付源码：商品名称存进数据库时截成 64 个字符、存不下 emoji；再次打开同一笔订单时与存下来的比较，
// 不同就拒绝；查单时 trade_no 优先于 out_trade_no；退款只改 status，重发通知时 trade_status 仍是 TRADE_SUCCESS；
// 通知和跳回地址的参数与签名完全相同，status 不是 0 就会签发跳回地址，包括预授权没有扣成（4）和已退款（2）。
//
// 协议接口：GET/POST /submit.php（收银台页面，点击按钮模拟付款）、GET /api.php?act=order
// 控制接口：
//   POST /__pay     {"orderNo":"...","notify":true}          标记为已付款并发送通知，返回通知的结果和跳回地址
//   POST /__notify  {"orderNo":"...","params":{...},"key":"...","sign":"...","method":"POST"}   发送任意通知，可改参数或伪造签名
//   POST /__refund  {"orderNo":"..."}                         标记为已退款；之后用 /__notify 模拟退款后重发通知
//   POST /__control {"query":{...},"ignoreTradeNo":true}      覆盖下一次起的查单响应，或模拟不支持按交易号查单的平台；{} 恢复正常
//   GET  /__orders、GET /__requests                           查看收到的订单和请求（不含密钥）
//
// 本文件会被单独挂载到容器里，不能引用其他文件；签名在这里独立实现，用来与网站的实现互相核对。
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const defaultPid = "1001";
export const defaultKey = "mock-epay-key-0123456789abcdef";

/** 与彩虹易支付的 makeSign 相同：排序、跳过 sign / sign_type / 空值、末尾直接拼密钥 */
export function makeSign(params, key) {
  let text = "";
  for (const name of Object.keys(params).sort()) {
    if (name !== "sign" && name !== "sign_type" && params[name] !== "") text += `${name}=${params[name]}&`;
  }
  return createHash("md5").update(text.slice(0, -1) + key).digest("hex");
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** varchar(64)、三字节的 utf8 字符集、sql_mode 为空：遇到四字节字符就截断，最多 64 个字符 */
const storedName = (name) => name.replace(/[\u{10000}-\u{10FFFF}].*$/su, "").slice(0, 64);

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const pageOf = (title, body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1>${body}`;

export function createMockEpay({ pid = defaultPid, key = defaultKey, legacy = false } = {}) {
  /** 平台的订单表，按创建顺序 */
  const rows = [];
  /** 每个商户订单号最近打开的一条 */
  const orders = new Map();
  const requests = [];
  let control = {};
  let sequence = 0;

  /** 通知和跳回带同样的参数；真实平台会把金额转成浮点数再输出，因此 10.00 变成 10 */
  function noticeParams(order) {
    return {
      pid: order.pid, trade_no: order.tradeNo, out_trade_no: order.orderNo, type: order.type, name: order.name,
      money: String(Number(order.money)), trade_status: "TRADE_SUCCESS",
    };
  }

  function signed(params, signKey = key) {
    return { ...params, sign: makeSign(params, signKey), sign_type: "MD5" };
  }

  async function notify(order, { params = {}, key: signKey, sign, method = "GET" } = {}) {
    // 真实平台先把订单改为已支付，再发通知；指定了签名或密钥的是伪造的通知，与平台无关
    if (order.status === 0 && sign === undefined && signKey === undefined) order.status = 1;
    const query = signed({ ...noticeParams(order), ...params }, signKey);
    if (sign !== undefined) query.sign = sign;
    const encoded = new URLSearchParams(query).toString();
    const response = await fetch(method === "GET" ? `${order.notifyUrl}?${encoded}` : order.notifyUrl, {
      method,
      redirect: "manual",
      ...(method === "GET" ? {} : { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: encoded }),
    });
    const text = await response.text();
    return { status: response.status, text, accepted: /success/i.test(text) };
  }

  const returnUrl = (order) => `${order.returnUrl}?${new URLSearchParams(signed(noticeParams(order)))}`;

  function submit(params) {
    const { sign, sign_type: signType, ...rest } = params;
    if (params.pid !== pid) return { error: "商户ID不存在" };
    if (sign !== makeSign(params, key) || signType !== "MD5") return { error: "签名校验失败，请返回重试！" };
    if (!/^[a-zA-Z0-9._\-|]{1,32}$/.test(rest.out_trade_no ?? "")) return { error: "订单号(out_trade_no)格式不正确" };
    if (!/^\d+(\.\d{1,2})?$/.test(rest.money ?? "") || Number(rest.money) <= 0) return { error: "金额不合法" };
    for (const field of ["notify_url", "return_url", "name"]) if (!rest[field]) return { error: `${field}不能为空` };
    if (/[?#]/.test(rest.notify_url + rest.return_url)) return { error: "通知地址不支持带参数" };
    const existing = legacy ? null : orders.get(rest.out_trade_no);
    if (existing) {
      if (existing.status > 0) return { error: "该订单已完成支付，请勿重复发起支付" };
      const same = existing.money === rest.money && existing.name === rest.name && existing.notifyUrl === rest.notify_url && existing.returnUrl === rest.return_url;
      return same ? { order: existing } : { error: "支付参数有变化，请更换订单号重新发起支付" };
    }
    sequence += 1;
    const order = {
      orderNo: rest.out_trade_no, tradeNo: `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}${String(sequence).padStart(5, "0")}`,
      pid, type: rest.type ?? "", name: storedName(rest.name), money: rest.money, notifyUrl: rest.notify_url, returnUrl: rest.return_url, status: 0,
    };
    rows.push(order);
    orders.set(order.orderNo, order);
    return { order };
  }

  function queryOrder(query) {
    if (control.query) return control.query;
    if (query.get("pid") !== pid) return { code: -3, msg: "商户ID不存在" };
    if (query.get("key") !== key) return { code: -3, msg: "商户密钥错误" };
    const tradeNo = control.ignoreTradeNo ? "" : query.get("trade_no");
    const order = rows.find((row) => (tradeNo ? row.tradeNo === tradeNo : row.orderNo === query.get("out_trade_no")));
    if (!order) return { code: -1, msg: "订单号不存在" };
    return {
      code: 1, msg: "succ", trade_no: order.tradeNo, out_trade_no: order.orderNo, api_trade_no: null, type: order.type, pid: Number(pid),
      addtime: "2026-01-01 00:00:00", endtime: null, name: order.name, money: order.money, param: null, buyer: null, status: order.status,
    };
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://mock.local");
    const json = (payload, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    const html = (title, body, status = 200) => {
      response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      response.end(pageOf(title, body));
    };
    try {
      const body = request.method === "POST" ? await readBody(request) : "";
      if (!url.pathname.startsWith("/__")) {
        requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries([...url.searchParams].filter(([name]) => name !== "key")) });
      }
      if (url.pathname === "/submit.php") {
        const { error, order } = submit(Object.fromEntries(request.method === "POST" ? new URLSearchParams(body) : url.searchParams));
        if (error) return html("站点提示信息", `<p>${escapeHtml(error)}</p>`);
        const pay = `/__checkout?${new URLSearchParams({ orderNo: order.orderNo })}`;
        return html("模拟收银台", `<p>${escapeHtml(order.name)}，¥${escapeHtml(order.money)}，平台订单号 ${order.tradeNo}</p><p><a href="${pay}">模拟付款成功</a>　<a href="${pay}&notify=0">付款成功但不发送通知</a></p>`);
      }
      if (url.pathname === "/api.php" && url.searchParams.get("act") === "order") return json(queryOrder(url.searchParams));
      if (url.pathname === "/__checkout") {
        const order = orders.get(url.searchParams.get("orderNo"));
        if (!order) return html("站点提示信息", "<p>订单不存在</p>", 404);
        order.status = 1;
        const silent = url.searchParams.get("notify") === "0";
        if (!silent) await notify(order);
        response.writeHead(302, { Location: silent ? order.returnUrl : returnUrl(order) });
        return response.end();
      }
      if (["/__pay", "/__notify", "/__refund"].includes(url.pathname)) {
        const input = JSON.parse(body);
        const order = orders.get(input.orderNo);
        if (!order) return json({ error: "order not found" }, 404);
        if (url.pathname === "/__refund") {
          order.status = 2;
          return json({ ok: true });
        }
        if (url.pathname === "/__notify") return json(await notify(order, input));
        order.status = 1;
        return json({ tradeNo: order.tradeNo, returnUrl: returnUrl(order), notice: input.notify === false ? null : await notify(order) });
      }
      if (url.pathname === "/__control") {
        control = JSON.parse(body);
        return json({ ok: true });
      }
      if (url.pathname === "/__orders") return json(rows);
      if (url.pathname === "/__requests") return json(requests);
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "mock failed" }, 500);
    }
  });

  return { server, rows, orders, requests, notify, returnUrl, signed, noticeParams, setControl: (next) => { control = next; } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 4020);
  const host = process.env.MOCK_HOST ?? "127.0.0.1";
  createMockEpay({
    pid: process.env.MOCK_EPAY_PID || defaultPid, key: process.env.MOCK_EPAY_KEY || defaultKey, legacy: process.env.MOCK_EPAY_LEGACY === "1",
  }).server.listen(port, host, () => {
    console.log(`mock epay gateway: http://${host}:${port}`);
  });
}
