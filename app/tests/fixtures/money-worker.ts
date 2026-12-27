// 由 recharge.node.ts 启动的独立进程：多个进程同时对同一个数据库随机执行各种会动余额的操作。
import { readFileSync } from "node:fs";
import { hashSessionToken } from "../../lib/auth";
import { CodedError } from "../../lib/coded-error";
import { appConfig } from "../../lib/config";
import * as db from "../../lib/db";
import { createRechargeOrder } from "../../lib/recharge";
import { confirmOrder, handleNotice, handleReturn, voidOrder } from "../../lib/recharge-check";
import { cleanupRechargeOrders } from "../../lib/recharge-cleanup";

export interface MoneyPlan {
  admin: string;
  sessionToken: string;
  password: string;
  users: string[];
  orders: Array<{ orderNo: string; good: string; second: string; forged: string }>;
}

const [databasePath, startAt, planFile, seedText, rounds] = process.argv.slice(2);
Object.assign(appConfig, { databasePath, appBaseUrl: "https://shop.example.test" });
db.getDb();
const plan = JSON.parse(readFileSync(planFile, "utf8")) as MoneyPlan;
const actor = { id: plan.admin, sessionHash: hashSessionToken(plan.sessionToken) };
// 可以重现的随机数
let seed = Number(seedText);
const random = (limit: number): number => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
  return Math.floor((seed / 0x80000000) * limit);
};
const pick = <T>(items: T[]): T => items[random(items.length)];
const counts: Record<string, number> = {};
const bump = (name: string): void => {
  counts[name] = (counts[name] ?? 0) + 1;
};

const actions: Array<() => void | Promise<void>> = [
  async () => bump(`notice ${await handleNotice(new URLSearchParams(pick(plan.orders).good))}`),
  async () => bump(`notice ${await handleNotice(new URLSearchParams(pick(plan.orders).good))}`),
  async () => bump(`second ${await handleNotice(new URLSearchParams(pick(plan.orders).second))}`),
  async () => bump(`forged ${await handleNotice(new URLSearchParams(pick(plan.orders).forged))}`),
  async () => {
    await handleReturn(new URLSearchParams(pick(plan.orders).good));
    bump("return");
  },
  async () => {
    const { orderNo } = pick(plan.orders);
    await confirmOrder(actor, orderNo, { tradeNo: `M${orderNo.slice(-12)}`, merchantOrderNo: orderNo, note: "", verifiedOnPlatform: true, currentPassword: plan.password });
    bump("vouched");
  },
  () => {
    voidOrder(plan.admin, pick(plan.orders).orderNo, "测试");
    bump("voided");
  },
  () => bump(`cleanup ${cleanupRechargeOrders() > 0}`),
  () => {
    db.adjustUserBalance({ userId: pick(plan.users), amount: random(2) ? 37 : -11, note: "x", actorId: plan.admin });
    bump("adjusted");
  },
  () => {
    createRechargeOrder(pick(plan.users), { amount: "3", payType: "alipay" });
    bump("ordered");
  },
  ...Array.from({ length: 3 }, () => () => {
    const task = db.createGenerationTask({
      userId: pick(plan.users), mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 2, creditsPerImage: 7, creditsSurcharge: 1, templateId: null,
      sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
    });
    const next = random(3);
    if (next === 0) {
      db.cancelGenerationTask(task.id);
    } else {
      for (const claimed of db.claimQueuedTasks(3)) {
        if (next === 1) db.markTaskFailed(claimed.id, "x");
        else db.completeTask(claimed.id, [], "x");
      }
    }
    bump(["cancelled", "failed", "completed"][next]);
  }),
];

async function main(): Promise<void> {
  while (Date.now() < Number(startAt)) {
    // 忙等，尽量让各进程同时开始
  }
  for (let round = 0; round < Number(rounds); round += 1) {
    try {
      await pick(actions)();
    } catch (error) {
      // 预期的业务拒绝（已到账、余额不足等）带有状态码；其他错误（例如数据库繁忙）说明有问题
      const status = (error as { status?: number }).status;
      if (error instanceof CodedError || status !== undefined) bump("refused");
      else throw error;
    }
  }
  console.log(JSON.stringify(counts));
  db.closeDb();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
