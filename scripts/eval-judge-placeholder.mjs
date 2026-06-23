if (!process.env.GEMINI_API_KEY) {
  console.log("eval:judge skipped: GEMINI_API_KEY is not set.");
  process.exit(0);
}

console.log("eval:judge placeholder: configure real Gemini judge prompts before enabling paid/manual evaluation.");
