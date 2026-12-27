// 由 recharge.node.ts 启动的独立进程：等到约定的时刻，和其他进程同时处理同一个通知。
import { appConfig } from "../../lib/config";
import { closeDb, getDb } from "../../lib/db";
import { handleNotice } from "../../lib/recharge-check";

const [databasePath, startAt, ...queries] = process.argv.slice(2);
Object.assign(appConfig, { databasePath, appBaseUrl: "https://shop.example.test" });
getDb();
while (Date.now() < Number(startAt)) {
  // 忙等，尽量让各进程在同一毫秒开始
}
void Promise.all(queries.map((query) => handleNotice(new URLSearchParams(query)))).then((results) => {
  console.log(JSON.stringify(results));
  closeDb();
});
