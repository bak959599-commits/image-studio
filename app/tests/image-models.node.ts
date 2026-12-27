import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { parseGatewayMetadata } from "../lib/gateway-metadata";
import * as catalog from "../lib/image-models";
import { resolveModelPreset } from "../lib/model-presets";

// 不受本机 .env 影响
process.env.SUB2API_API_KEY = "";
Object.assign(appConfig, { imageApiBaseUrl: "", imageApiKey: "", imageModel: "gpt-image-2", imageModelConfigured: false });

let workspace = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-models-test-"));
  appConfig.databasePath = path.join(workspace, "app.db");
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

function channel(id: string, priority: number, model = "") {
  return { id, name: id, enabled: true, priority, baseUrl: `https://${id}.example.test/v1`, model, apiKey: `sk-${id}` };
}

function modelInput(apiModel: string, overrides = {}) {
  return {
    apiModel,
    displayName: apiModel,
    vendor: "",
    description: "",
    enabled: true,
    isDefault: false,
    costPerImage: 0.01,
    capabilities: resolveModelPreset(apiModel).capabilities,
    channels: [],
    ...overrides,
  };
}

function named(name: string, info: unknown = null) {
  return { name, metadata: info ? parseGatewayMetadata(info) : null };
}

test("a fresh install has no channel and no models, and says so", () => {
  assert.deepEqual(db.getImageProviderChannels(), []);
  assert.deepEqual(catalog.listImageModels(), []);
  assert.equal(catalog.getAvailableImageModels().status, "no_channel");
  assert.throws(() => catalog.resolveRequestedModel(null), /未配置渠道/);

  db.saveImageProviderChannels([channel("gateway", 1)]);
  assert.equal(catalog.getAvailableImageModels().status, "no_model");
});

test("migrates the previous single model and adds columns to an old database", () => {
  const old = new DatabaseSync(appConfig.databasePath);
  old.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE generation_tasks (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL, negative_prompt TEXT,
      size TEXT NOT NULL, quantity INTEGER NOT NULL, template_id TEXT, source_image_id TEXT,
      reference_strength REAL NOT NULL DEFAULT 0.6, style_strength REAL NOT NULL DEFAULT 0.7,
      cost_estimate REAL NOT NULL DEFAULT 0, error_message TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
    );
    INSERT INTO generation_tasks (id, mode, status, prompt, size, quantity, created_at)
      VALUES ('task_old', 'text_to_image', 'queued', 'old', 'auto', 1, '2025-01-01T00:00:00.000Z');
  `);
  const insert = old.prepare("INSERT INTO app_settings VALUES ('image_provider_channels', ?, '2025-01-01')");
  insert.run(JSON.stringify([channel("main", 1, "gpt-image-2"), channel("backup", 2, "gpt-image-2-backup")]));
  old.close();

  const models = catalog.listImageModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].apiModel, "gpt-image-2");
  assert.equal(models[0].isDefault, true);
  assert.equal(models[0].costPerImage, appConfig.costPerImage);
  assert.equal(models[0].capabilities.maxN, 1);
  assert.deepEqual(
    catalog.channelCandidatesForModel(models[0]).map((item) => [item.channel.id, item.model]),
    [["main", "gpt-image-2"], ["backup", "gpt-image-2-backup"]],
  );

  // 升级前排队的任务没有模型，按默认模型处理
  const oldTask = db.getGenerationTask("task_old");
  assert.equal(oldTask?.model_id, null);
  assert.equal(catalog.resolveTaskModel(oldTask!).id, models[0].id);

  // 迁移只发生一次
  catalog.deleteImageModel(models[0].id);
  assert.deepEqual(catalog.listImageModels(), []);
});

test("keeps exactly one enabled default and supports reordering", () => {
  const [first, second] = catalog.createImageModels([modelInput("flux-2-pro"), modelInput("gpt-image-2")]);
  const defaults = () => catalog.listImageModels().filter((model) => model.isDefault).map((model) => model.apiModel);
  assert.deepEqual(defaults(), ["flux-2-pro"]);
  catalog.updateImageModel(second.id, { isDefault: true });
  assert.deepEqual(defaults(), ["gpt-image-2"]);
  catalog.updateImageModel(second.id, { enabled: false });
  assert.deepEqual(defaults(), ["flux-2-pro"]);
  catalog.reorderImageModels([second.id, first.id]);
  assert.deepEqual(catalog.listImageModels().map((model) => model.id), [second.id, first.id]);
});

test("binds models to channels and falls back by priority", () => {
  db.saveImageProviderChannels([channel("low", 5), channel("high", 1)]);
  const [any, bound, orphan] = catalog.createImageModels([
    modelInput("gpt-image-2"),
    modelInput("flux-2-pro", { channels: [{ channelId: "low", upstreamModel: "bfl/flux-2-pro" }] }),
    modelInput("recraftv3", { channels: [{ channelId: "gone", upstreamModel: null }] }),
  ]);
  const route = (model: typeof any) => catalog.channelCandidatesForModel(model).map((item) => `${item.channel.id}:${item.model}`);
  assert.deepEqual(route(any), ["high:gpt-image-2", "low:gpt-image-2"]);
  assert.deepEqual(route(bound), ["low:bfl/flux-2-pro"]);
  assert.deepEqual(route(orphan), []);
  assert.deepEqual(catalog.getAvailableImageModels().models.map((model) => model.id), [any.id, bound.id]);
  assert.throws(() => catalog.resolveRequestedModel(orphan.id), /已停用/);
});

test("importing keeps admin edits and links extra channels", () => {
  db.saveImageProviderChannels([channel("a", 1), channel("b", 2)]);
  const first = catalog.importChannelModels("a", [named("gpt-image-2"), named("mystery")]);
  assert.deepEqual(first.imported.map((model) => model.channels[0].channelId), ["a", "a"]);
  assert.equal(first.imported[1].capabilities.imageEdit, false);
  catalog.updateImageModel(first.imported[0].id, { displayName: "自定义", costPerImage: 0.2 });

  const second = catalog.importChannelModels("b", [named("gpt-image-2")]);
  assert.deepEqual([second.imported.length, second.linked], [0, 1]);
  const model = catalog.getImageModel(first.imported[0].id)!;
  assert.equal(model.displayName, "自定义");
  assert.deepEqual(model.channels.map((item) => item.channelId), ["a", "b"]);
});

test("tasks record the model, quality and per-model cost", () => {
  const task = db.createGenerationTask({
    userId: null, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quality: "high", quantity: 4,
    modelId: "mdl_1", modelName: "GPT Image", costPerImage: 0.05, templateId: null, sourceImageId: null,
    referenceStrength: 0.6, styleStrength: 0.7,
  });
  assert.equal(task.cost_estimate, 0.2);
  // 模型不在目录里（已删除）：使用任务里的名称快照
  const publicTask = db.toPublicTask(task);
  assert.deepEqual([publicTask.modelId, publicTask.modelName, publicTask.quality], ["mdl_1", "GPT Image", "high"]);

  const image = db.createGeneratedImage({ taskId: task.id, filePath: "a.png", width: 1, height: 1, prompt: "p", mode: "text_to_image", templateId: null });
  assert.equal(db.toPublicImage(image).modelName, "GPT Image");
  const [listed] = db.listImages({ isAdmin: true, mode: null, templateId: null, keyword: null, page: 1, pageSize: 10 });
  assert.equal(db.toPublicImage(listed).modelName, "GPT Image");
});

test("a channel without an API key is rejected instead of silently dropped", () => {
  assert.throws(() => db.saveImageProviderChannels([{ ...channel("x", 1), apiKey: "" }]), /缺少 API Key/);
});

test("gateway metadata drives import, and refresh keeps unrelated admin edits", () => {
  db.saveImageProviderChannels([channel("gateway", 1)]);
  const info = {
    mode: "image_generation", provider: "bfl", provider_label: "Black Forest Labs", edit: true,
    size_mode: "pixels", max_pixels: 1_056_768, retires: "2027-06-30",
  };
  const [model] = catalog.importChannelModels("gateway", [named("bfl/flux-3.1-image", info)]).imported;
  assert.deepEqual([model.displayName, model.vendor, model.gateway?.retires], ["flux-3.1-image", "Black Forest Labs", "2027-06-30"]);
  assert.equal(model.capabilities.pixels.maxPixels, 1_056_768);
  assert.equal(catalog.previewGatewayRefresh(model, parseGatewayMetadata(info)), null);

  const edited = catalog.updateImageModel(model.id, {
    displayName: "自定义", costPerImage: 0.5, description: "说明",
    capabilities: { ...model.capabilities, qualities: ["hd"], maxN: 3, maxReferenceImages: 7, extraParams: { seed: 1 } },
  });
  assert.equal(edited.gateway?.provider, "bfl");

  const changed = { ...info, provider_label: "BFL", size_mode: "list", sizes: ["1024x1024"], retires: "2028-01-01" };
  assert.deepEqual(catalog.previewGatewayRefresh(edited, parseGatewayMetadata(changed)), {
    fields: ["厂商", "尺寸规则", "下线日期"], recommended: true,
  });
  assert.equal(catalog.refreshFromGateway("gateway", [named("bfl/flux-3.1-image", changed)]), 1);
  const refreshed = catalog.getImageModel(model.id)!;
  assert.deepEqual(
    [refreshed.displayName, refreshed.costPerImage, refreshed.description, refreshed.vendor, refreshed.gateway?.retires],
    ["自定义", 0.5, "说明", "BFL", "2028-01-01"],
  );
  const { capabilities } = refreshed;
  assert.deepEqual([capabilities.sizeMode, capabilities.sizes], ["openai", ["1024x1024"]]);
  assert.deepEqual([capabilities.qualities, capabilities.maxN, capabilities.maxReferenceImages], [["hd"], 3, 7]);
  assert.deepEqual(capabilities.extraParams, { seed: 1 });

  // 管理员改过网关字段、网关本身没变：仍可刷新，但不默认勾选
  const overridden = catalog.updateImageModel(model.id, { vendor: "我的标签" });
  assert.deepEqual(catalog.previewGatewayRefresh(overridden, parseGatewayMetadata(changed)), { fields: ["厂商"], recommended: false });
});

test("cost and quota follow the number of images delivered", () => {
  const user = db.createUser({ email: "n@example.test", name: "n", passwordHash: "x", role: "member", groupId: null, monthlyQuota: 1000 });
  const task = db.createGenerationTask({
    userId: user.id, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 4,
    costPerImage: 0.05, creditsPerImage: 30, templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });
  db.claimQueuedTasks(1);
  assert.equal(db.getUserFunds(user.id).allowanceUsed, 120);
  db.completeTask(task.id, ["a", "b"].map((id) => ({ id, filePath: `${id}.png`, width: 1, height: 1, pixels: null })));
  assert.equal(db.getGenerationTask(task.id)?.cost_estimate, 0.1);
  assert.equal(db.getUserFunds(user.id).allowanceUsed, 60);
});

test("task and history names follow the live source label, falling back to the snapshot", () => {
  db.saveImageProviderChannels([channel("relay", 1), channel("gateway", 2)]);
  const [codex, official] = catalog.createImageModels([
    modelInput("gpt-image-2", { channels: [{ channelId: "relay", upstreamModel: null }] }),
    modelInput("openai/gpt-image-2", { displayName: "gpt-image-2", channels: [{ channelId: "gateway", upstreamModel: null }] }),
  ]);
  const taskFor = (model: typeof codex) => db.createGenerationTask({
    userId: null, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 1, modelId: model.id,
    modelName: "旧快照", templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });
  const task = taskFor(codex);
  const names = () => [db.toPublicTask(task).modelName, db.toPublicTask(taskFor(official)).modelName];
  assert.deepEqual(names(), ["gpt-image-2 · relay", "gpt-image-2 · gateway"]);

  db.saveImageProviderChannels([{ ...channel("relay", 1), name: "Codex" }, { ...channel("gateway", 2), name: "OpenAI官方Key" }]);
  assert.deepEqual(names(), ["gpt-image-2 · Codex", "gpt-image-2 · OpenAI官方Key"]);
  assert.deepEqual(catalog.toPublicImageModel(official).source, "OpenAI官方Key");

  catalog.updateImageModels([codex.id, official.id], { sourceLabel: "合并", description: "说明", costPerImage: 0.1, enabled: false });
  assert.deepEqual(names(), ["gpt-image-2 · 合并（gpt-image-2）", "gpt-image-2 · 合并（openai/gpt-image-2）"]);
  for (const model of catalog.listImageModels()) {
    assert.deepEqual([model.description, model.costPerImage, model.enabled, model.isDefault], ["说明", 0.1, false, false]);
  }

  catalog.updateImageModels([codex.id], { sourceLabel: null });
  db.saveImageProviderChannels([{ ...channel("gateway", 2), name: "OpenAI官方Key" }]);
  assert.equal(names()[0], "旧快照");
  catalog.deleteImageModel(official.id);
  assert.throws(() => catalog.updateImageModels([codex.id, official.id], { description: "x" }), /模型不存在/);
  assert.equal(catalog.getImageModel(codex.id)?.description, "说明");
});
