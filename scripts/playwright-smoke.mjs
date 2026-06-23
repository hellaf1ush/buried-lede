try {
  const mod = await import("@playwright/test");
  console.log(`Playwright module available: ${Boolean(mod)}`);
  console.log("Run a browser smoke after installing browsers: npx playwright install chromium && npm run smoke:playwright");
} catch {
  console.log("Playwright is not installed. This smoke is optional in default local test runs.");
}
