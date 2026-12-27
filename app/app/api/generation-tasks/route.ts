import { NextRequest, NextResponse } from "next/server";
import {
  createGenerationTask,
  getConversation,
  getImageFilePathById,
  getTemplate,
  getTaskImages,
  listGenerationTasks,
  toPublicTask,
} from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { imageModelLabel, quoteTask, resolveRequestedModel } from "@/lib/image-models";
import { requestTextTokens } from "@/lib/image-request";
import { resolveModelSize, validateModelRequest } from "@/lib/model-capabilities";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { assertConversationAccess, assertImageReferenceAccess, assertQueueAvailable, assertCreditsAvailable, assertTemplateReadAccess } from "@/lib/permissions";
import { createGenerationTaskSchema, listTasksQuerySchema, pageOwnerSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const query = listTasksQuerySchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    const rows = listGenerationTasks({
      userId: user.id,
      isAdmin: user.role === "admin",
      statuses: query.status,
      limit: query.limit,
    });
    const tasks = rows.map((task) => toPublicTask(task, getTaskImages(task.id)));
    return NextResponse.json({ tasks });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const body = await readJson(request);
    const { ownerId } = pageOwnerSchema.parse(body);
    if (ownerId !== undefined && ownerId !== user.id) {
      // 同一个浏览器在别的标签页换了账号，这个页面还不知道。放过去就会扣新账号的积分
      return jsonError("当前登录的账号已经换了，这次没有提交", 412, "owner_changed");
    }
    const input = createGenerationTaskSchema.parse(body);

    const conversation = input.conversationId ? getConversation(input.conversationId) : null;
    if (input.conversationId) {
      if (!conversation) {
        return jsonError("会话不存在", 404);
      }
      assertConversationAccess(user, conversation);
    }

    if (input.templateId) {
      const template = getTemplate(input.templateId);
      if (!template) {
        return jsonError("模板不存在", 404);
      }
      assertTemplateReadAccess(user, template);
    }

    const allSourceImageIds: string[] = [];
    if (input.sourceImageId) {
      allSourceImageIds.push(input.sourceImageId);
    }
    if (input.sourceImageIds) {
      allSourceImageIds.push(...input.sourceImageIds);
    }

    for (const imgId of allSourceImageIds) {
      assertImageReferenceAccess(user, imgId);
    }

    if (input.mode !== "text_to_image" && allSourceImageIds.length > 0) {
      const anyMissing = allSourceImageIds.some((imgId) => !getImageFilePathById(imgId));
      if (anyMissing) {
        return jsonError("参考图不存在或已无法访问", 400);
      }
    }

    const model = resolveRequestedModel(input.modelId);
    const modelName = imageModelLabel(model);
    const referenceCount = input.mode === "text_to_image" ? 0 : new Set(allSourceImageIds).size;
    const modelError = validateModelRequest(modelName, model.capabilities, {
      mode: input.mode,
      size: input.size,
      quality: input.quality,
      resolution: input.resolution,
      referenceCount,
    });
    if (modelError) {
      return jsonError(modelError, 400);
    }

    assertQueueAvailable(user);
    // 与 createGenerationTask 使用同样的条件判断是否套用固定提示词
    const fixedPrompt = input.applyFixedPrompt && conversation?.fixed_prompt_enabled === 1 ? conversation.fixed_prompt : null;
    const textTokens = requestTextTokens({ ...input, fixedPrompt }, model.capabilities);
    const price = quoteTask(model, { ...input, referenceCount, textTokens });
    if (input.expectedCredits !== null && price.total > input.expectedCredits) {
      return jsonError(`价格已更新：本次需要 ${price.total}，请刷新页面确认后再提交`, 409);
    }
    assertCreditsAvailable(user, price.total);

    const task = createGenerationTask({
      ...input,
      mode: input.mode === "edit_image" ? "image_to_image" : input.mode,
      modelId: model.id,
      modelName,
      ...price.fields,
      resolution: input.resolution,
      requestedSize: resolveModelSize(input.size, model.capabilities, input.resolution),
      userId: user.id,
      referenceImageIds: (input.sourceImageIds ?? []).filter((imageId) => imageId !== input.sourceImageId),
    });
    return NextResponse.json(
      {
        taskId: task.id,
        conversationId: task.conversation_id,
        status: task.status,
        task: toPublicTask(task),
      },
      { status: 201 },
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
