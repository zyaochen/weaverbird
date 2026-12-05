import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Tests that want claude kept running in tmux (or its web terminal) set it themselves; the rest expect `claude -p`.
    env: { WB_CLAUDE_BACKEND: "print", WB_TERMINAL: "0" },
    include: ["tests/**/*.test.ts"],
    exclude: ["_legacy/**", "tests/**/*.e2e.test.ts"],
  },
});
