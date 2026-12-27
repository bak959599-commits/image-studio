import { test } from "node:test";
import assert from "node:assert/strict";
import { ZodError } from "zod";
import { handleRouteError } from "../lib/http";

/** 接口返回的内容，以及写进服务器日志的内容 */
async function reply(error: unknown): Promise<{ status: number; body: unknown; logged: string }> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    const response = handleRouteError(error);
    return { status: response.status, body: await response.json(), logged: lines.join("\n") };
  } finally {
    console.error = original;
  }
}

test("an internal error does not reach the browser, but is logged in full", async () => {
  const locked = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  for (const error of [locked, new TypeError("Cannot read properties of undefined (reading 'id')"), new Error("ENOENT: no such file, open 'C:\\data\\app.db'"), new Error("")]) {
    const { body, logged, status } = await reply(error);
    assert.deepEqual([status, body], [500, { error: "服务器处理失败" }], error.message);
    assert.ok(logged.includes(error.message), logged);
  }
  assert.match((await reply(locked)).logged, /ERR_SQLITE_ERROR 5 database is locked/);
});

test("an explanation written by the program is still shown", async () => {
  const { body, logged, status } = await reply(new Error("模板不存在"));
  assert.deepEqual([status, body], [500, { error: "模板不存在" }]);
  assert.match(logged, /模板不存在/);
});

test("an error that states its status is returned as it is", async () => {
  const quota = Object.assign(new Error("积分不足"), { status: 402, publicCode: "insufficient_funds" });
  assert.deepEqual(await reply(quota), { status: 402, body: { error: "积分不足", code: "insufficient_funds" }, logged: "" });
  const upstream = await reply(Object.assign(new Error("upstream says no"), { status: 502 }));
  assert.deepEqual([upstream.status, upstream.body], [502, { error: "upstream says no" }]);
  assert.deepEqual((await reply({ status: 404, message: "not here" })).body, { error: "not here" });
  assert.deepEqual((await reply(new ZodError([{ code: "custom", path: [], message: "名称不能为空" }]))).body, { error: "名称不能为空" });
});

test("anything else gets the general text", async () => {
  for (const error of ["boom", null, { status: "x", message: "secret detail" }]) {
    const { body, status } = await reply(error);
    assert.deepEqual([status, body], [500, { error: "服务器处理失败" }]);
  }
});
