// 由 redeem.node.ts 启动的独立进程：和其他进程按同样的节拍兑换同一批卡密。
// 不能一口气换完：先拿到写锁的那个会在别人醒来之前全部换掉，就不是在抢同一张了。
import { appConfig } from "../../lib/config";
import { closeDb, getDb } from "../../lib/db";
import { redeemCode } from "../../lib/redeem";
import { waitForStart, waitUntil } from "./race";

const [databasePath, ...attempts] = process.argv.slice(2);
Object.assign(appConfig, { databasePath });
getDb();
void waitForStart().then((startAt) => {
  const from = Date.now();
  const results = attempts.map((attempt, index) => {
    waitUntil(startAt + index * 5);
    // 随机错开零点几毫秒，让各种先后顺序都出现
    const begin = performance.now() + Math.random() * 0.4;
    while (performance.now() < begin);
    const [userId, code] = attempt.split("=");
    try {
      return redeemCode(userId, code).credits;
    } catch (error) {
      return (error as { publicCode?: string }).publicCode ?? String(error);
    }
  });
  console.log(JSON.stringify({ results, from, to: Date.now() }));
  closeDb();
});
