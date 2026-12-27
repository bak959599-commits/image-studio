// 很长的会话只返回最近的一段，按时间先后排列。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";

let workspace = "";
let conversationId = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-history-test-"));
  Object.assign(appConfig, { databasePath: path.join(workspace, "app.db"), imageApiBaseUrl: "", imageApiKey: "" });
  const user = db.createUser({ email: "a@example.test", name: "a", passwordHash: "x", role: "member", groupId: null, monthlyQuota: null });
  conversationId = db.createConversation("长会话", user.id).id;
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

const ask = (prompt: string) =>
  db.createGenerationTask({
    userId: null, conversationId, mode: "text_to_image", prompt, negativePrompt: null, size: "auto", quantity: 1, templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });

test("a long conversation shows its latest messages and tasks, oldest first", () => {
  for (let index = 1; index <= 105; index += 1) {
    ask(`第 ${index} 次`);
    db.createConversationMessage({ conversationId, role: "assistant", content: `答复 ${index}`, taskId: null, imageId: null });
  }
  const tasks = db.listConversationTasks(conversationId).map(({ prompt }) => prompt);
  assert.deepEqual([tasks.length, tasks[0], tasks.at(-1)], [100, "第 6 次", "第 105 次"]);
  const messages = db.listConversationMessages(conversationId).map(({ content }) => content);
  assert.deepEqual([messages.length, messages[1], messages.at(-1)], [200, "答复 6", "答复 105"]);
  // 同一毫秒写入的也保持先后
  db.getDb().exec("UPDATE conversation_messages SET created_at = '2026-01-01'; UPDATE generation_tasks SET created_at = '2026-01-01'");
  assert.deepEqual([db.listConversationMessages(conversationId).at(-1)?.content, db.listConversationTasks(conversationId).at(-1)?.prompt], ["答复 105", "第 105 次"]);
});

test("a short conversation is returned whole, and images of a task are found through an index", () => {
  ask("一次");
  assert.deepEqual([db.listConversationTasks(conversationId).length, db.listConversationMessages(conversationId).length], [1, 1]);
  const [plan] = db.getDb().prepare("EXPLAIN QUERY PLAN SELECT * FROM generated_images WHERE task_id = ? ORDER BY created_at ASC").all("t");
  assert.match(String(plan.detail), /USING INDEX idx_generated_images_task/);
});
