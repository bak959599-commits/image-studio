import {
  BarChart3,
  Coins,
  CreditCard,
  GalleryVerticalEnd,
  Images,
  KeyRound,
  LayoutTemplate,
  Lightbulb,
  MessageCircle,
  MessagesSquare,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Ticket,
  Users,
  Wallet,
  Workflow,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

// 配色用的标记：这里只标明“这是什么”，颜色和取色规则都在 app/palette.css

/** 栏目和它的图标。新增栏目时在这里加一项，再到 palette.css 的“栏目色”登记颜色 */
const areaIcons = {
  workbench: Sparkles,
  params: SlidersHorizontal,
  chat: MessageCircle,
  list: MessagesSquare,
  history: Images,
  canvas: Workflow,
  cases: Lightbulb,
  templates: LayoutTemplate,
  topup: Wallet,
  admin: GalleryVerticalEnd,
  overview: BarChart3,
  users: Users,
  groups: Shield,
  models: KeyRound,
  credits: Coins,
  payments: CreditCard,
  cards: Ticket,
  settings: Settings,
} satisfies Record<string, LucideIcon>;

export type Area = keyof typeof areaIcons;

/** 标题和菜单项前面的栏目图标 */
export function AreaIcon({ area }: { area: Area }) {
  const Icon = areaIcons[area];
  return <span className="area-icon" data-area={area} aria-hidden="true"><Icon /></span>;
}

/**
 * 来源的颜色名，没有固定颜色的来源返回 undefined，显示为灰色。
 * 只能按名称判断：公开的模型数据只有来源名称，任务和图片只有“模型名 · 来源”这段文字，都没有渠道 id 或类型。
 * 渠道改名后如果不再包含下面的字样，会变成灰色，在这里补上新名称即可。
 */
export function sourceTone(source: string): string | undefined {
  const name = source.replace(/（[^（]*）$/, ""); // 同名模型后面会再加“（厂商或 API 名称）”
  if (/codex/i.test(name)) {
    return "codex";
  }
  return /openai/i.test(name) && name.includes("官方") ? "official" : undefined;
}

/** “来源 · 其他说明”，开头的来源带自己的颜色；开头不是来源时原样显示 */
export function SourceDetail({ text }: { text: string }) {
  const source = text.split(" · ", 1)[0];
  const tone = sourceTone(source);
  return tone ? <><span data-source={tone}>{source}</span>{text.slice(source.length)}</> : <>{text}</>;
}

/** “模型名 · 来源”，来源带自己的颜色。外面包一层，放在 flex 容器里也是一整段文字 */
export function ModelName({ name }: { name: string }) {
  const cut = name.lastIndexOf(" · ");
  const source = cut > 0 ? name.slice(cut + 3) : "";
  const tone = sourceTone(source);
  return tone ? <span>{name.slice(0, cut + 3)}<span data-source={tone}>{source}</span></span> : <>{name}</>;
}
