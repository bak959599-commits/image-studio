// 容器入口：同时运行 Web 和 worker。任意一个退出，就停掉另一个并以非零状态退出，
// 由 Docker 的 restart 策略整体重启。
//
// 以 root 启动时，先把 /app/data 的属主改为 node（宿主机绑定挂载的目录通常属于 root），
// 再把自身和子进程都降权为 node。改属主失败时保留 root 并给出警告；RUN_AS_ROOT=true 可跳过降权。
import { spawn } from "node:child_process";
import { chownSync, lchownSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

const dataDir = "/app/data";
const nodeUid = 1000;
const nodeGid = 1000;
const forceKillAfterMs = 8_000;

function log(message) {
  console.log(`[container] ${message}`);
}

function takeOwnership(target) {
  const stat = lstatSync(target);
  if (stat.uid !== nodeUid || stat.gid !== nodeGid) {
    (stat.isSymbolicLink() ? lchownSync : chownSync)(target, nodeUid, nodeGid);
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) {
      takeOwnership(path.join(target, name));
    }
  }
}

function dropPrivileges() {
  if (process.getuid?.() !== 0) {
    return;
  }
  if (process.env.RUN_AS_ROOT === "true") {
    log("RUN_AS_ROOT=true，以 root 运行");
    return;
  }
  try {
    mkdirSync(path.join(dataDir, "images"), { recursive: true });
    takeOwnership(dataDir);
  } catch (error) {
    log(`警告：无法调整 ${dataDir} 的属主（${error.message}），继续以 root 运行`);
    return;
  }
  process.setgroups([nodeGid]);
  process.setgid(nodeGid);
  process.setuid(nodeUid);
  process.env.HOME = "/home/node";
  log("已降权为 node 用户");
}

dropPrivileges();

const commands = {
  web: ["node_modules/next/dist/bin/next", "start", "-p", process.env.PORT || "3000"],
  worker: ["--import", "tsx", "workers/image-worker.ts"],
};

let exitCode = null;
const children = new Map();

function shutdown(code, reason) {
  if (exitCode !== null) {
    return;
  }
  exitCode = code;
  log(reason);
  for (const child of children.values()) {
    child.kill("SIGTERM");
  }
  // 子进程不响应 SIGTERM 时强制结束，避免超过 docker stop 的默认 10 秒。
  setTimeout(() => {
    for (const child of children.values()) {
      child.kill("SIGKILL");
    }
  }, forceKillAfterMs).unref();
  exitWhenDone();
}

function exitWhenDone() {
  if (exitCode !== null && children.size === 0) {
    process.exit(exitCode);
  }
}

for (const [name, args] of Object.entries(commands)) {
  const child = spawn(process.execPath, args, { stdio: "inherit" });
  children.set(name, child);
  const finished = (detail) => {
    if (children.delete(name)) {
      shutdown(1, `${name} 已退出（${detail}），停止容器`);
      exitWhenDone();
    }
  };
  child.on("exit", (code, signal) => finished(signal ?? `code ${code}`));
  child.on("error", (error) => finished(error.message));
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => shutdown(0, `收到 ${signal}，正在停止`));
}
