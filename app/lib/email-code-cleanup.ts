import { atomic } from "./db";
import { deleteOldEmailCodes } from "./email-code-store";

/** 清理旧的注册验证码，由 worker 每小时调用。每天的发送总数要从近 24 小时的记录里数，因此留两天 */
export const cleanupEmailCodes = (): number => atomic((database) => deleteOldEmailCodes(database, new Date(Date.now() - 2 * 86_400_000).toISOString()));
