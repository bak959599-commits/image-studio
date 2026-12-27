// 页面打开之后，同一个浏览器在别的标签页换了账号：带着 ownerId 的提交和上传不能算到新账号头上。
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as tasksRoute from "../app/api/generation-tasks/route";
import * as sourceImagesRoute from "../app/api/source-images/route";
import { createUserSession, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { createImageModels } from "../lib/image-models";
import { resolveModelPreset } from "../lib/model-presets";
import { normalizePrice } from "../lib/pricing";

const site = "https://img.shop.test";
const defaults = { ...appConfig };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let workspace = "";
let owner = "";
let other = "";
let otherCookie = "";
let modelId = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-owner-test-"));
  Object.assign(appConfig, defaults, { databasePath: path.join(workspace, "app.db"), imageStorageDir: path.join(workspace, "images"), appBaseUrl: site, imageApiBaseUrl: "", imageApiKey: "" });
  [owner, other] = ["owner", "other"].map((name) => {
    const { id } = db.createUser({ email: `${name}@example.test`, name, passwordHash: "x", role: "member", groupId: null, monthlyQuota: 0 });
    db.adjustUserBalance({ userId: id, amount: 1000, note: "充值", actorId: id });
    return id;
  });
  // 页面是 owner 打开的，浏览器里现在登录的是 other
  otherCookie = `${sessionCookieName()}=${createUserSession(other).token}`;
  db.saveImageProviderChannels([{ id: "c0", name: "渠道", enabled: true, priority: 1, baseUrl: "http://127.0.0.1:9/v1", apiKey: "k" }]); // 只需要存在，不会真的去连
  [{ id: modelId }] = createImageModels([{
    apiModel: "gpt-image-2", displayName: "测试模型", vendor: "", description: "", enabled: true, isDefault: true, costPerImage: 0.1,
    capabilities: resolveModelPreset("gpt-image-2").capabilities, channels: [], price: normalizePrice({ base: 100 }),
  }]);
});

afterEach(() => {
  db.closeDb();
  Object.assign(appConfig, defaults);
  rmSync(workspace, { force: true, recursive: true });
});

async function post(route: { POST: (request: NextRequest) => Promise<Response> }, body: BodyInit, cookie = otherCookie) {
  const response = await route.POST(new NextRequest(site, { method: "POST", headers: { host: "img.shop.test", ...(cookie ? { cookie } : {}) }, body }));
  return { status: response.status, body: await response.json() };
}

const submit = (extra: object = {}, cookie?: string) =>
  post(tasksRoute, JSON.stringify({ mode: "text_to_image", prompt: "一只猫", modelId, conversationId: null, ...extra }), cookie);

function upload(ownerIds: Array<string | File>, image: File | null = new File([png], "参考图.png", { type: "image/png" }), cookie?: string) {
  const form = new FormData();
  if (image) form.append("image", image);
  ownerIds.forEach((value) => form.append("ownerId", value));
  return post(sourceImagesRoute, form, cookie);
}

/** 数据库里每张表的全部内容，加上图片目录里的全部文件 */
function everything(): unknown {
  const tables = db.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  return {
    files: existsSync(appConfig.imageStorageDir) ? readdirSync(appConfig.imageStorageDir, { recursive: true }).sort() : [],
    rows: Object.fromEntries(tables.map(({ name }) => [name, db.getDb().prepare(`SELECT * FROM ${name}`).all()])),
  };
}

const count = (table: string) => db.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(other)?.n;
const balance = () => db.getUserFunds(other).balance;

test("a task is created as before without an owner, and with the right one", async () => {
  for (const [index, extra] of [{}, { ownerId: other }].entries()) {
    const { body, status } = await submit(extra);
    assert.equal(status, 201, body.error);
    assert.deepEqual([body.task.userId, count("generation_tasks"), balance()], [other, index + 1, 1000 - 100 * (index + 1)]);
  }
});

test("a task from someone else's page is refused before anything else happens", async () => {
  const switched = { status: 412, body: { error: "当前登录的账号已经换了，这次没有提交", code: "owner_changed" } };
  const before = everything();
  for (const extra of [
    {},
    // 其他参数也不合法：账号先核对
    { mode: "nonsense" }, { prompt: "" }, { quantity: 3 }, { conversationId: "missing" }, { templateId: "missing" }, { modelId: "missing" },
    { mode: "image_to_image" }, { mode: "image_to_image", sourceImageId: "missing" }, { expectedCredits: 1 },
  ]) {
    assert.deepEqual(await submit({ ownerId: owner, ...extra }), switched, JSON.stringify(extra));
  }
  assert.deepEqual(everything(), before);
  // 余额不够也一样：说的是账号换了，不是请充值
  db.adjustUserBalance({ userId: other, amount: -1000, note: "扣完", actorId: other });
  assert.deepEqual(await submit({ ownerId: owner }), switched);
  assert.deepEqual([(await submit({ ownerId: other })).status, balance()], [402, 0]);
});

test("a reference image is saved as before without an owner, and with the right one", async () => {
  for (const [index, ownerIds] of [[], [other]].entries()) {
    const { body, status } = await upload(ownerIds);
    assert.equal(status, 201, body.error);
    assert.equal(db.getSourceImage(body.imageId)?.user_id, other);
    assert.equal(count("source_images"), index + 1);
  }
});

test("a reference image from someone else's page is refused before anything else happens", async () => {
  const switched = { status: 412, body: { error: "当前登录的账号已经换了，这次没有上传", code: "owner_changed" } };
  const before = everything();
  const text = new File(["不是图片"], "a.txt", { type: "text/plain" });
  for (const image of [undefined, null, text, new File([text], "a.png", { type: "image/png" })]) {
    assert.deepEqual(await upload([owner], image), switched);
  }
  assert.deepEqual(everything(), before);
});

test("an owner that is not a string, or empty, is a mistake in the page", async () => {
  const before = everything();
  for (const ownerId of ["", 1, null, true, [other], { id: other }]) {
    const { body, status } = await submit({ ownerId });
    assert.deepEqual([status, /^ownerId /.test(body.error)], [400, true], JSON.stringify(ownerId));
  }
  // 表单里只有文本和文件两种
  for (const ownerId of ["", new File([other], "owner.txt", { type: "text/plain" })]) {
    const { body, status } = await upload([ownerId]);
    assert.deepEqual([status, /^ownerId /.test(body.error)], [400, true]);
  }
  assert.deepEqual(everything(), before);
});

test("without a login the answer is the same whoever the page belongs to", async () => {
  const before = everything();
  const refused = { status: 401, body: { error: "请先登录" } };
  for (const cookie of ["", `${sessionCookieName()}=made-up`]) {
    for (const ownerId of [owner, other, "usr_missing", ""]) {
      assert.deepEqual(await submit({ ownerId }, cookie), refused);
      assert.deepEqual(await upload([ownerId], undefined, cookie), refused);
    }
  }
  assert.deepEqual(everything(), before);
});
