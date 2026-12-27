// 由 redeem-api.node.ts 启动的独立进程：用同一个去重标识反复生成，再不带标识抢着生成，直到超过每日上限。
import { appConfig } from "../../lib/config";
import { closeDb, getDb } from "../../lib/db";
import { issueCodes } from "../../lib/redeem-api";
import { waitForStart } from "./race";

const [databasePath, keyId] = process.argv.slice(2);
Object.assign(appConfig, { databasePath });
getDb();
const issue = (requestId: string | null): string => {
  try {
    const { body } = issueCodes(keyId, "203.0.113.1", { credits: 100, quantity: 1, validDays: null, note: "", requestId });
    return (body as { codes: Array<{ code: string }> }).codes[0].code;
  } catch (error) {
    return (error as { publicCode?: string }).publicCode ?? String(error);
  }
};
void waitForStart().then(() => {
  console.log(JSON.stringify([...Array.from({ length: 5 }, () => issue("same-order")), ...Array.from({ length: 60 }, () => issue(null))]));
  closeDb();
});
