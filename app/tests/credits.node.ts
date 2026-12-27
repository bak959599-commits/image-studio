import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import { creditMonth } from "../lib/credit-ledger";
import * as db from "../lib/db";
import * as catalog from "../lib/image-models";
import { updateUserSchema } from "../lib/validation";

let workspace = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-credits-test-"));
  Object.assign(appConfig, { databasePath: path.join(workspace, "app.db"), imageApiBaseUrl: "", imageApiKey: "", costPerImage: 0.04 });
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

function createUser(monthlyQuota: number | null) {
  return db.createUser({ email: "u@example.test", name: "u", passwordHash: "x", role: "member", groupId: null, monthlyQuota });
}

function createTask(userId: string, quantity: number, creditsPerImage: number, creditsSurcharge = 0) {
  return db.createGenerationTask({
    userId, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity, creditsPerImage, creditsSurcharge,
    templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });
}

function complete(taskId: string, count: number): boolean {
  return db.completeTask(taskId, Array.from({ length: count }, (_, index) => ({
    id: `${taskId}_${index}`, filePath: `${taskId}/${index}.png`, width: 1, height: 1, pixels: null,
  })));
}

function funds(userId: string) {
  const { allowanceUsed, balance } = db.getUserFunds(userId);
  return [allowanceUsed, balance];
}

const entries = (userId: string) => db.listCreditEntries({ userId, page: 1, pageSize: 50 }).entries;

test("allowance is spent before the balance, and failure refunds both", () => {
  const user = createUser(100);
  db.adjustUserBalance({ userId: user.id, amount: 50, note: "充值", actorId: "admin" });
  const task = createTask(user.id, 4, 30);
  assert.deepEqual(funds(user.id), [100, 30]);
  assert.equal(db.getGenerationTask(task.id)?.credits_charged, 120);

  db.claimQueuedTasks(1);
  db.markTaskFailed(task.id, "boom");
  db.markTaskFailed(task.id, "again");
  assert.deepEqual(funds(user.id), [0, 50]);
  assert.equal(db.getGenerationTask(task.id)?.credits_charged, 0);
  assert.deepEqual(entries(user.id).map((entry) => [entry.type, entry.allowanceDelta, entry.balanceDelta, entry.balanceAfter]), [
    ["refund", 100, 20, 50], ["consume", -100, -20, 30], ["monthly_reset", 0, 0, 50], ["topup", 0, 50, 50],
  ]);
});

test("insufficient funds reject the task without leaving anything behind", () => {
  const user = createUser(100);
  assert.throws(() => createTask(user.id, 4, 30), { status: 402, message: /需要 120，本月额度剩余 100，余额 0/ });
  assert.equal(db.countActiveTasks(user.id), 0);
  assert.deepEqual(funds(user.id), [0, 0]);
  assert.equal(entries(user.id).length, 0);
});

test("settles for the images actually returned, never above the confirmed price", () => {
  const user = createUser(100);
  const fewer = createTask(user.id, 4, 10, 5);
  db.claimQueuedTasks(1);
  assert.equal(complete(fewer.id, 2), true);
  assert.deepEqual(funds(user.id), [25, 0]);

  const more = createTask(user.id, 1, 10);
  db.claimQueuedTasks(1);
  complete(more.id, 3);
  assert.deepEqual(funds(user.id), [35, 0]);
  assert.equal(db.getGenerationTask(more.id)?.credits_charged, 10);
});

test("a task that is no longer processing cannot be completed", () => {
  const user = createUser(100);
  const task = createTask(user.id, 1, 40);
  db.claimQueuedTasks(1);
  db.cancelGenerationTask(task.id);
  assert.equal(complete(task.id, 1), false);
  assert.equal(db.getTaskImages(task.id).length, 0);
  assert.deepEqual(funds(user.id), [0, 0]);
});

test("a partial user update keeps the group, so nobody becomes unlimited by accident", () => {
  const user = createUser(null);
  db.updateUser(user.id, updateUserSchema.parse({ groupId: "grp_default" }));
  for (const patch of [{ name: "新名字" }, { status: "active" }, { role: "member" }, {}]) {
    db.updateUser(user.id, updateUserSchema.parse(patch));
    assert.equal(db.getUserFunds(user.id).available, 2900, JSON.stringify(patch));
  }
  db.updateUser(user.id, updateUserSchema.parse({ monthlyQuota: 7 }));
  db.updateUser(user.id, updateUserSchema.parse({ name: "u" }));
  assert.equal(db.getUserFunds(user.id).available, 7);
  // 明确传 null 才是移出分组、取消单独额度
  const cleared = db.updateUser(user.id, updateUserSchema.parse({ groupId: null, monthlyQuota: null }));
  assert.deepEqual([cleared.group_id, db.getUserFunds(user.id).available], [null, null]);
});

test("cancelling or deleting the conversation refunds a pending task once", () => {
  const user = createUser(100);
  const canceled = createTask(user.id, 1, 40);
  db.cancelGenerationTask(canceled.id);
  db.cancelGenerationTask(canceled.id);
  assert.deepEqual(funds(user.id), [0, 0]);

  const deleted = createTask(user.id, 1, 40);
  db.deleteConversationWithGeneratedImages(deleted.conversation_id!);
  assert.deepEqual(funds(user.id), [0, 0]);

  const kept = createTask(user.id, 1, 40);
  db.claimQueuedTasks(1);
  complete(kept.id, 1);
  db.deleteConversationWithGeneratedImages(kept.conversation_id!);
  assert.deepEqual(funds(user.id), [40, 0], "删除会话不能返还已消费的额度");
});

test("unlimited users are tracked, deductions cannot overdraw, resets are recorded once", () => {
  const user = createUser(null);
  createTask(user.id, 4, 1000);
  assert.deepEqual(funds(user.id), [4000, 0]);
  assert.equal(db.getUserFunds(user.id).available, null);
  assert.throws(() => db.adjustUserBalance({ userId: user.id, amount: -1, note: "x", actorId: "a" }), { status: 400 });
  db.recordMonthlyCreditResets();
  db.recordMonthlyCreditResets();
  assert.equal(entries(user.id).filter((entry) => entry.type === "monthly_reset").length, 1);
});

test("finance prefers measured upstream cost and ignores unmeasured failures", () => {
  const user = createUser(1000);
  const [measured, estimated, failed] = [createTask(user.id, 1, 10), createTask(user.id, 1, 10), createTask(user.id, 1, 10)];
  db.claimQueuedTasks(3);
  db.recordTaskUpstreamUsage(measured.id, { costUsd: 0.2, tokens: { textIn: 1, imageIn: 2, imageOut: 3 }, channel: null });
  complete(measured.id, 1);
  complete(estimated.id, 1);
  db.markTaskFailed(failed.id, "x");
  const { month } = db.getAdminStats().finance;
  assert.deepEqual([month.credits, Number(month.upstreamCostUsd.toFixed(4)), month.measuredTasks, month.succeededTasks], [20, 0.24, 1, 2]);
});

test("migrates image quotas so everyone keeps the same number of images", () => {
  // 先用当前结构建库，再去掉标记和新数据，还原升级前的状态
  const user = createUser(null);
  const override = db.createUser({ email: "o@example.test", name: "o", passwordHash: "x", role: "member", groupId: null, monthlyQuota: 7 });
  db.updateUser(user.id, { groupId: "grp_default" });
  const done = createTask(user.id, 4, 0);
  db.claimQueuedTasks(1);
  complete(done.id, 4);
  const pending = createTask(user.id, 2, 0);
  const [model, unknownCost] = catalog.createImageModels([0.1, 0].map((costPerImage) => ({
    apiModel: "gpt-image-2", displayName: "x", vendor: "", description: "", enabled: true, isDefault: true, costPerImage, capabilities: {}, channels: [],
  })));
  db.closeDb();
  const raw = new DatabaseSync(appConfig.databasePath);
  raw.exec(`
    DELETE FROM app_settings WHERE key = 'credits_migrated';
    DROP TABLE credit_ledger;
    UPDATE user_groups SET monthly_quota = 100;
    UPDATE users SET monthly_quota = 7 WHERE id = '${override.id}';
    UPDATE generation_tasks SET credits_per_image = NULL, credits_charged = NULL;
    UPDATE image_models SET price_json = NULL;
  `);
  raw.close();

  assert.equal(db.getUserGroup("grp_default")?.monthly_quota, 2900);
  assert.equal(db.getUserById(override.id)?.monthly_quota, 203);
  assert.deepEqual(funds(user.id), [6 * 29, 0]);
  assert.deepEqual(catalog.getImageModel(model.id)?.price, { usage: false, base: 72, cells: {}, auto: null, referenceSurcharge: 0 });
  assert.equal(catalog.getImageModel(unknownCost.id)?.price.base, 29, "成本未知的模型不能变成免费");
  assert.equal(entries(user.id).every((entry) => creditMonth(new Date(entry.createdAt)) === creditMonth()), true);

  // 升级时排队的任务仍可退款
  db.cancelGenerationTask(pending.id);
  assert.deepEqual(funds(user.id), [4 * 29, 0]);

  // 只执行一次
  db.closeDb();
  assert.equal(db.getUserGroup("grp_default")?.monthly_quota, 2900);
  assert.deepEqual(funds(user.id), [4 * 29, 0]);
});
