import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "apps/**/*.test.tsx", "apps/**/*.test.mjs"],
    coverage: {
      reporter: ["text", "json", "html"],
    },
  },
});
