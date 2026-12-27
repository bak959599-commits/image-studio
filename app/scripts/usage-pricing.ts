// 查看或切换模型的计价方式。切换为按量计费前，会先从渠道刷新元数据以取得 token 公式。
//
//   node --import tsx scripts/usage-pricing.ts                          列出全部模型，不做修改
//   node --import tsx scripts/usage-pricing.ts on  <API 模型名>...       切换为按量计费
//   node --import tsx scripts/usage-pricing.ts off <API 模型名>...       恢复各自原来的统一价或定价表
//
// 在容器里执行（以 node 用户运行，避免数据库文件变成 root 所有）：
//   docker compose exec -u node app node --import tsx scripts/usage-pricing.ts
// 从管道执行的脚本里调用时加 -T 并重定向标准输入（docker compose exec -T ... < /dev/null），否则它会读走后面的脚本。
import { discoverChannelModels } from "../lib/channel-models";
import { getCreditSettings, getImageProviderChannels } from "../lib/db";
import { listImageModels, refreshFromGateway, updateImageModels } from "../lib/image-models";
import { priceRange, supportsUsagePricing } from "../lib/pricing";
import type { ImageModel } from "../lib/types";

function print(models: ImageModel[]): void {
  for (const model of models) {
    console.log(
      [
        model.enabled ? "启用" : "停用",
        model.apiModel,
        priceRange(model.price),
        supportsUsagePricing(model.capabilities, model.gateway?.pricing) ? "可按量计费" : "没有 token 公式",
        `画质 ${model.capabilities.qualities.join("/") || "无"}`,
        `参考图 ${model.price.referenceSurcharge}`,
      ].join(" | "),
    );
  }
}

/** 从各自的来源渠道刷新；管理员关掉的画质和档位会保留 */
async function refresh(models: ImageModel[]): Promise<void> {
  for (const channel of getImageProviderChannels()) {
    const names = models.filter((model) => model.gatewayChannelId === channel.id).map((model) => model.apiModel);
    if (names.length > 0) {
      const { models: found } = await discoverChannelModels(channel);
      const count = refreshFromGateway(channel.id, found.filter((item) => names.includes(item.name)));
      console.log(`已从「${channel.name}」刷新 ${count} / ${names.length} 个模型`);
    }
  }
}

async function main(): Promise<void> {
  const [action, ...names] = process.argv.slice(2);
  if (action === undefined) {
    print(listImageModels());
    return;
  }
  const targets = listImageModels().filter((model) => names.includes(model.apiModel));
  const missing = names.filter((name) => !targets.some((model) => model.apiModel === name));
  if ((action !== "on" && action !== "off") || names.length === 0 || missing.length > 0) {
    throw new Error(missing.length > 0 ? `找不到模型：${missing.join("、")}` : "用法：usage-pricing.ts [on|off <API 模型名>...]");
  }
  if (action === "on") {
    await refresh(targets);
  }
  const updated = updateImageModels(targets.map((model) => model.id), {}, { usagePricing: action === "on" });
  const { priceMarkup, usdCnyRate } = getCreditSettings();
  console.log(`已更新 ${updated.length} 个模型；汇率 ${usdCnyRate}，加价 ${priceMarkup}`);
  print(updated);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
