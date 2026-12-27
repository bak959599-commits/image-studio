// 由 canvas-project.node.ts 启动的独立进程：和其他进程按同样的节拍，以同一个版本为基准保存同一批用户的画布。
import { appConfig } from "../../lib/config";
import { canvasVersion, closeDb, getDb, saveCanvasProject } from "../../lib/db";
import { waitForStart, waitUntil } from "./race";

export interface CanvasAttempt {
  /** 保存成功时的新版本 */
  version: string | null;
  from: number;
  to: number;
}

const [databasePath, name, ...attempts] = process.argv.slice(2);
Object.assign(appConfig, { databasePath });
getDb();
void waitForStart().then((startAt) => {
  const now = () => performance.timeOrigin + performance.now();
  const results = attempts.map((attempt, index): CanvasAttempt => {
    // 没抢到写锁的进程要睡十几到几十毫秒才再试，留够时间让它赶上下一轮
    waitUntil(startAt + index * 40);
    // 随机错开零点几毫秒，让各种先后顺序都出现
    const from = now() + Math.random() * 0.4;
    while (now() < from);
    const [userId, baseVersion] = attempt.split("=");
    const { project, saved } = saveCanvasProject({ userId, baseVersion: baseVersion || null, format: 1, snapshot: name });
    return { version: saved ? canvasVersion(project) : null, from, to: now() };
  });
  console.log(JSON.stringify(results));
  closeDb();
});
