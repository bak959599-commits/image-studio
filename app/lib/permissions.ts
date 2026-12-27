import { AuthError } from "./auth";
import { appConfig } from "./config";
import { insufficientFunds } from "./credit-ledger";
import {
  countActiveTasks,
  getConversation,
  getGeneratedImage,
  getGenerationTask,
  getSourceImage,
  getCreditSettings,
  isTopupAvailable,
  getUserFunds,
} from "./db";
import type { ConversationRow, CurrentUser, GenerationTaskRow, GeneratedImageRow, SourceImageRow, TemplateRow } from "./types";

function isAdmin(user: CurrentUser): boolean {
  return user.role === "admin";
}

export function assertConversationAccess(user: CurrentUser, conversation: ConversationRow): void {
  if (isAdmin(user) || conversation.user_id === user.id) {
    return;
  }
  throw new AuthError("无权访问该会话", 403);
}

export function assertTaskAccess(user: CurrentUser, task: GenerationTaskRow): void {
  if (isAdmin(user) || task.user_id === user.id) {
    return;
  }
  if (task.conversation_id) {
    const conversation = getConversation(task.conversation_id);
    if (conversation?.user_id === user.id) {
      return;
    }
  }
  throw new AuthError("无权访问该任务", 403);
}

export function assertGeneratedImageAccess(user: CurrentUser, image: GeneratedImageRow): void {
  const task = getGenerationTask(image.task_id);
  if (!task) {
    throw new AuthError("图片所属任务不存在", 404);
  }
  assertTaskAccess(user, task);
}

export function assertSourceImageAccess(user: CurrentUser, image: SourceImageRow): void {
  if (isAdmin(user) || image.user_id === user.id) {
    return;
  }
  throw new AuthError("无权访问该参考图", 403);
}

export function assertImageReferenceAccess(user: CurrentUser, imageId: string): void {
  const generated = getGeneratedImage(imageId);
  if (generated) {
    assertGeneratedImageAccess(user, generated);
    return;
  }

  const source = getSourceImage(imageId);
  if (source) {
    assertSourceImageAccess(user, source);
    return;
  }

  throw new AuthError("参考图不存在或已无法访问", 400);
}

export function assertTemplateReadAccess(user: CurrentUser, template: TemplateRow): void {
  if (template.owner_user_id === null || isAdmin(user) || template.owner_user_id === user.id) {
    return;
  }
  throw new AuthError("无权访问该模板", 403);
}

export function assertTemplateManageAccess(user: CurrentUser, template: TemplateRow): void {
  if (template.owner_user_id === null) {
    if (isAdmin(user)) {
      return;
    }
    throw new AuthError("只有管理员可以管理平台模板", 403);
  }

  if (isAdmin(user) || template.owner_user_id === user.id) {
    return;
  }

  throw new AuthError("无权管理该模板", 403);
}

export function assertQueueAvailable(user: Pick<CurrentUser, "id">): void {
  const limit = appConfig.maxActiveTasksPerUser;
  if (limit <= 0) {
    return;
  }
  const active = countActiveTasks(user.id);
  if (active >= limit) {
    throw new AuthError(`你有 ${active} 个任务正在排队或生成，最多同时 ${limit} 个，请等待完成后再提交`, 429);
  }
}

/** 提前给出清晰的错误；真正的扣费在创建任务的事务里再次校验 */
export function assertCreditsAvailable(user: Pick<CurrentUser, "id">, credits: number): void {
  const funds = getUserFunds(user.id);
  if (credits > 0 && funds.available !== null && funds.available < credits) {
    throw insufficientFunds(funds, credits, getCreditSettings().creditUnit, isTopupAvailable());
  }
}
