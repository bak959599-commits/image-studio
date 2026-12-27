import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import * as catalog from "../lib/image-models";
import { resolveModelPreset } from "../lib/model-presets";

process.env.SUB2API_API_KEY = "";
const gatewayUrl = "http://gateway:4000/v1";
let workspace = "";

function setEnv(baseUrl: string, apiKey: string): void {
  Object.assign(appConfig, { imageApiBaseUrl: baseUrl, imageApiKey: apiKey, imageModelConfigured: false });
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-builtin-test-"));
  appConfig.databasePath = path.join(workspace, "app.db");
  setEnv(gatewayUrl, "sk-env");
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

const saved = (id: string, baseUrl: string, apiKey: string, extra = {}) => ({
  id, name: id, enabled: true, priority: 1, baseUrl, model: "", apiKey, createdAt: "2025-01-01T00:00:00.000Z", updatedAt: "", ...extra,
});
const store = (channels: unknown[]) => db.setAppSetting("image_provider_channels", JSON.stringify(channels));
const summary = () => db.getImageProviderChannels().map((item) => [item.id, item.baseUrl, item.apiKey]);

/** 模拟旧版本写入的模型：写入时还没有内置渠道的概念 */
function addModel(apiModel: string, channelIds: string[]) {
  setEnv("", "");
  const [model] = catalog.createImageModels([{
    apiModel, displayName: apiModel, vendor: "", description: "", enabled: true, isDefault: false, costPerImage: 0,
    capabilities: resolveModelPreset(apiModel).capabilities,
    channels: channelIds.map((channelId) => ({ channelId, upstreamModel: null })),
  }]);
  setEnv(gatewayUrl, "sk-env");
  return model;
}

test("env provides a built-in channel that always follows the environment", () => {
  assert.deepEqual(summary(), [["builtin_env", gatewayUrl, "sk-env"]]);
  assert.equal(db.getImageProviderChannels()[0].name, "聚合网关");
  setEnv(gatewayUrl, "sk-rotated");
  assert.deepEqual(summary(), [["builtin_env", gatewayUrl, "sk-rotated"]]);
  assert.equal(db.getPublicAdminSettings().imageProviderChannels[0].builtin, true);
});

test("saving only changes name, enabled and priority of the built-in channel", () => {
  db.saveImageProviderChannels([
    { id: "builtin_env", name: "我的网关", enabled: false, priority: 3, baseUrl: "https://evil.test/v1", apiKey: "sk-evil" },
    { name: "中转", enabled: true, priority: 1, baseUrl: "https://relay.test/v1", apiKey: "sk-relay" },
  ]);
  const [relay, builtin] = db.getImageProviderChannels();
  assert.deepEqual([relay.name, relay.apiKey, relay.builtin], ["中转", "sk-relay", undefined]);
  assert.deepEqual(
    [builtin.name, builtin.enabled, builtin.priority, builtin.baseUrl, builtin.apiKey],
    ["我的网关", false, 3, gatewayUrl, "sk-env"],
  );
  assert.equal(db.getAppSetting("image_provider_channels")?.includes("sk-env"), false);

  // 提交里漏掉内置渠道也不会删除它；只剩内置渠道也合法
  db.saveImageProviderChannels([{ id: "builtin_env", name: "我的网关", enabled: true, priority: 1, baseUrl: "" }]);
  assert.deepEqual(summary(), [["builtin_env", gatewayUrl, "sk-env"]]);
  db.saveImageProviderChannels([]);
  assert.deepEqual(summary(), [["builtin_env", gatewayUrl, "sk-env"]]);
});

test("an untouched saved default card is absorbed and its bindings follow", () => {
  store([saved("legacy_sub2api", `${gatewayUrl}/`, "sk-old-env", { name: "默认 API Key 渠道", priority: 4 }), saved("chn_relay", "https://relay.test/v1", "sk-relay")]);
  const model = addModel("flux-2-pro", ["legacy_sub2api", "chn_relay"]);
  assert.deepEqual(summary(), [["chn_relay", "https://relay.test/v1", "sk-relay"], ["builtin_env", gatewayUrl, "sk-env"]]);
  const builtin = db.getImageProviderChannels()[1];
  assert.deepEqual([builtin.name, builtin.priority], ["聚合网关", 4]);
  assert.deepEqual(catalog.getImageModel(model.id)?.channels.map((item) => item.channelId), ["builtin_env", "chn_relay"]);

  // 之后更换环境变量地址，旧条目不会重新出现
  setEnv("http://gateway-new:4000/v1", "sk-env");
  assert.equal(summary().length, 2);
});

test("an overwritten default card survives next to the built-in channel", () => {
  store([saved("legacy_sub2api", "https://relay.test/v1", "sk-relay")]);
  const model = addModel("flux-2-pro", ["legacy_sub2api"]);
  // 原有渠道保持优先
  assert.deepEqual(summary(), [["legacy_sub2api", "https://relay.test/v1", "sk-relay"], ["builtin_env", gatewayUrl, "sk-env"]]);
  const candidates = catalog.channelCandidatesForModel(catalog.getImageModel(model.id)!);
  assert.deepEqual(candidates.map((item) => item.channel.apiKey), ["sk-relay"]);
});

const bindings = () => catalog.listImageModels().map((model) => model.channels.map((item) => item.channelId));

test("live state: unbound models stay on the relay when the gateway channel appears", () => {
  store([saved("legacy_sub2api", "https://relay.test/v1", "sk-relay", { name: "默认 API Key 渠道" })]);
  for (const name of ["gpt-image-2", "flux-2-pro", "nano-banana", "seedream-4.5", "qwen-image"]) {
    addModel(name, []);
  }
  assert.deepEqual(summary().map(([id]) => id), ["legacy_sub2api", "builtin_env"]);
  assert.deepEqual(bindings(), Array.from({ length: 5 }, () => ["legacy_sub2api"]));
  for (const model of catalog.listImageModels()) {
    assert.deepEqual(catalog.channelCandidatesForModel(model).map((item) => item.channel.apiKey), ["sk-relay"]);
  }

  // 只执行一次：之后手动添加的未绑定模型仍表示任意渠道
  const [manual] = catalog.createImageModels([{
    apiModel: "manual", displayName: "manual", vendor: "", description: "", enabled: true, isDefault: false,
    costPerImage: 0, capabilities: {}, channels: [],
  }]);
  db.closeDb();
  assert.equal(summary().length, 2);
  assert.deepEqual(catalog.getImageModel(manual.id)?.channels, []);
  assert.equal(catalog.channelCandidatesForModel(manual).length, 2);
});

test("unbound models are left alone when the gateway was already one of the channels", () => {
  store([saved("legacy_sub2api", gatewayUrl, "sk-env"), saved("chn_relay", "https://relay.test/v1", "sk-relay", { priority: 2 })]);
  addModel("flux-2-pro", []);
  assert.equal(summary().length, 2);
  assert.deepEqual(bindings(), [[]]);
});

test("fresh installs keep unbound models, and synced models bind to their channel", () => {
  db.getImageProviderChannels();
  addModel("flux-2-pro", []);
  catalog.importChannelModels("builtin_env", [{ name: "gpt-image-2", metadata: null }]);
  db.getImageProviderChannels();
  assert.deepEqual(bindings(), [[], ["builtin_env"]]);
});

test("bindings to the never-saved default channel move to the built-in id", () => {
  const model = addModel("flux-2-pro", ["legacy_sub2api"]);
  db.getImageProviderChannels();
  assert.deepEqual(catalog.getImageModel(model.id)?.channels.map((item) => item.channelId), ["builtin_env"]);
});

test("same-URL entries are absorbed only when they use the same key", () => {
  store([saved("chn_copy", gatewayUrl, "sk-env"), saved("chn_second_key", gatewayUrl, "sk-other", { priority: 2 })]);
  const model = addModel("flux-2-pro", ["chn_copy", "builtin_env"]);
  assert.deepEqual(summary().map(([id]) => id), ["builtin_env", "chn_second_key"]);
  assert.deepEqual(catalog.getImageModel(model.id)?.channels.map((item) => item.channelId), ["builtin_env"]);
});

test("a single channel stored by very old versions is kept when it points elsewhere", () => {
  db.setAppSetting("sub2api_base_url", "https://old.test/v1");
  db.setAppSetting("sub2api_api_key", "sk-old");
  db.setAppSetting("image_model", "gpt-image-2");
  assert.deepEqual(summary().map(([id]) => id), ["legacy_sub2api", "builtin_env"]);
  // 旧模型仍能完成首次迁移（在事务中读取渠道）
  const [model] = catalog.listImageModels();
  assert.deepEqual([model.apiModel, model.channels.map((item) => item.channelId)], ["gpt-image-2", ["legacy_sub2api"]]);
});

test("without env every channel stays admin-managed", () => {
  setEnv("", "");
  store([saved("legacy_sub2api", gatewayUrl, "sk-a")]);
  assert.deepEqual(summary(), [["legacy_sub2api", gatewayUrl, "sk-a"]]);
  assert.throws(() => db.saveImageProviderChannels([]), /至少需要保留/);
  assert.throws(
    () => db.saveImageProviderChannels([{ id: "builtin_env", name: "x", enabled: true, priority: 1, baseUrl: "" }]),
    /请刷新页面/,
  );
});

test("incomplete or duplicate cards are rejected with the channel name", () => {
  const relay = { name: "中转", enabled: true, priority: 2, baseUrl: "https://relay.test/v1", apiKey: "k" };
  assert.throws(() => db.saveImageProviderChannels([{ ...relay, baseUrl: " " }]), /「中转」缺少 Base URL/);
  assert.throws(() => db.saveImageProviderChannels([{ ...relay, baseUrl: "relay.test/v1" }]), /「中转」的 Base URL 格式不正确/);
  assert.throws(() => db.saveImageProviderChannels([{ ...relay, apiKey: null }]), /「中转」缺少 API Key/);
  assert.throws(() => db.saveImageProviderChannels([{ ...relay, baseUrl: gatewayUrl, apiKey: "sk-env" }]), /与内置渠道重复/);
});
