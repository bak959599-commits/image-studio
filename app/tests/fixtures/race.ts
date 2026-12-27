// 让几个独立进程在同一毫秒开始抢：都准备好之后才约定时刻，机器很忙、启动很慢时也不会变成先后执行。
import { spawn } from "node:child_process";
import path from "node:path";

/** 由测试调用：启动几个进程，每个一组参数，返回它们各自输出的 JSON */
export async function runRace<T>(script: string, argsOfEach: string[][]): Promise<T[]> {
  const workers = argsOfEach.map((args) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(__dirname, script), ...args]);
    let [output, errors] = ["", ""];
    const ready = new Promise<void>((resolve) => child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.startsWith("ready\n")) resolve();
    }));
    child.stderr.on("data", (chunk) => (errors += chunk));
    const result = new Promise<T>((resolve, reject) => child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(output.slice("ready\n".length)) as T) : reject(new Error(errors)))));
    return { child, ready, result };
  });
  const results = Promise.all(workers.map(({ result }) => result));
  await Promise.race([Promise.all(workers.map(({ ready }) => ready)), results]);
  // 留得宽一些：机器很忙时，进程收到时刻可能要晚几百毫秒
  const startAt = Date.now() + 600;
  workers.forEach(({ child }) => child.stdin.end(String(startAt)));
  return results;
}

/** 忙等到某个时刻：定时器在 Windows 上会晚十几毫秒 */
export function waitUntil(time: number): void {
  while (Date.now() < time) {
    // 什么都不做
  }
}

/** 由被启动的进程调用：报告已经准备好，等到约定的时刻并返回它 */
export async function waitForStart(): Promise<number> {
  process.stdout.write("ready\n");
  let startAt = "";
  for await (const chunk of process.stdin) startAt += chunk;
  waitUntil(Number(startAt));
  return Number(startAt);
}
