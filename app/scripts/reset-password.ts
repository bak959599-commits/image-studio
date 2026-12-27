// 忘记密码时在服务器上重设。能执行它的人本来就能读写数据库，因此不再要求旧密码；该账号的所有登录会失效。
// 网站没有“忘记密码”功能，而修改收款账户需要登录密码，这是管理员忘记密码时的恢复办法。
//
//   docker compose exec -it -u node app node --import tsx scripts/reset-password.ts <邮箱>
//
// 他创建的卡密接口密钥也一并停用：密码泄露过的话，对方可能用它建过密钥，只改密码拦不住。
// 只是忘记密码、不想让正在发卡的脚本中断时，在邮箱后面加 --keep-keys。
//
// 按提示输入新密码（输入时会显示在屏幕上）；也可以从管道传入。密码不作为参数，以免留在命令历史里。
// 没有读到密码或密码不合格时报错并以非 0 退出，成功时输出“已修改”。
import { text } from "node:stream/consumers";
import { createInterface } from "node:readline/promises";
import { hashPassword } from "../lib/auth";
import { stopKeysOf } from "../lib/admin-security";
import { atomic, getUserByEmail, setUserPassword } from "../lib/db";

async function main(): Promise<void> {
  const options = process.argv.slice(2);
  const keepKeys = options.includes("--keep-keys");
  const [email, ...extra] = options.filter((option) => option !== "--keep-keys").map((option) => option.trim().toLowerCase());
  // 写错的参数不能忽略：把 --keep-keys 拼错的话，正在用的密钥就被停用了
  const unknown = [email ?? "", ...extra].find((option) => option.startsWith("-")) ?? extra[0];
  if (!email || unknown) {
    throw new Error(`没有修改：${unknown ? `不认识的参数 ${unknown}。` : ""}用法：reset-password.ts <邮箱> [--keep-keys]`);
  }
  const user = getUserByEmail(email);
  if (!user) {
    throw new Error(`找不到账号：${email}`);
  }
  const password = await readPassword();
  if (password.length < 8 || password.length > 200) {
    throw new Error("没有修改：密码需要 8 到 200 位");
  }
  const stopped = atomic((database) => {
    setUserPassword(user.id, hashPassword(password));
    return keepKeys ? [] : stopKeysOf(database, user, { name: "服务器", email: null }, "在服务器上重设了创建者的密码");
  });
  console.log(`已修改 ${user.email} 的密码，之前的登录已全部失效，请重新登录`);
  if (stopped.length > 0) {
    console.log(`他创建的卡密接口密钥已停用：${stopped.join("、")}。确认是自己建的，再到后台的“接口密钥”里逐个启用；不认识的请删除，并停用它生成的卡密`);
  } else if (keepKeys) {
    console.log("按要求没有停用他创建的卡密接口密钥。密码可能泄露过的话，请到后台的“接口密钥”里逐个检查");
  }
}

/** 管道内容末尾可能没有换行；readline 遇到这种输入会一直等待，进程随后静默退出，因此直接读到结束 */
async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const lines = (await text(process.stdin)).replace(/\r?\n$/, "");
    if (lines === "" || /[\r\n]/.test(lines)) {
      throw new Error(lines === "" ? "没有修改：没有读到新密码" : "没有修改：只能输入一行密码");
    }
    return lines;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<never>((_, reject) => prompt.once("close", () => reject(new Error("没有修改：输入已取消"))));
  try {
    return await Promise.race([prompt.question("新密码（至少 8 位）："), closed]);
  } finally {
    prompt.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
