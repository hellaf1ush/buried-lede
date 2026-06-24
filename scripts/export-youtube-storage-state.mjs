import { mkdir } from "node:fs/promises";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";

const profileDir = ".secrets/chrome-youtube-profile";
const statePath = ".secrets/youtube-storage-state.json";

await mkdir(".secrets", { recursive: true });

const context = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: { width: 1365, height: 900 }
});

const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://www.youtube.com", { waitUntil: "domcontentloaded" });

console.log("");
console.log("请在打开的浏览器里登录 YouTube 测试账号。");
console.log("登录完成并确认右上角头像已出现后，回到这里按 Enter。");
console.log("");

const rl = createInterface({ input, output });
await rl.question("按 Enter 导出 storage state...");
rl.close();

await context.storageState({ path: statePath });
await context.close();

console.log("");
console.log(`已导出 ${statePath}`);
console.log("不要提交 .secrets 目录。");
