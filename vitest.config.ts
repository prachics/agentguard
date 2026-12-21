import { defineConfig } from "vitest/config";

// The console in web/ has its own Vitest setup (jsdom); keep it out of this run.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
