// 降级透明化：把 LLM 层 5 个静默 fallback 点（gemini → deepseek）通过 AsyncLocalStorage
// 暴露给请求级处理函数，无需改任何 LLM 函数签名。每个请求在生成核心外包一层
// withProviderSwitchTracker，注册 onSwitch 回调；fallback 发生时 notifyProviderSwitch 触发回调
// → generate.ts 据此 emit("provider_switched") + 累计 actualProvider，让用户看到模型真切变了。
import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderName } from "./index";

export type ProviderSwitchSite = "article" | "json" | "stream-text" | "fivewoneh" | "chapter-retry";

export type ProviderSwitchInfo = {
  at: ProviderSwitchSite;
  from: ProviderName;
  to: ProviderName;
  reason: string;
};

const switchTracker = new AsyncLocalStorage<{
  onSwitch: (info: ProviderSwitchInfo) => void;
}>();

export function withProviderSwitchTracker<T>(
  onSwitch: (info: ProviderSwitchInfo) => void,
  fn: () => Promise<T>
): Promise<T> {
  return switchTracker.run({ onSwitch }, fn);
}

export function notifyProviderSwitch(info: ProviderSwitchInfo): void {
  switchTracker.getStore()?.onSwitch(info);
}
