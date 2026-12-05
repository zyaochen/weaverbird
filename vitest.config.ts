import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Tests that want claude kept running in tmux set it themselves; the rest expect `claude -p`.
    env: { WB_CLAUDE_BACKEND: "print" },
    include: ["tests/**/*.test.ts"],
    exclude: ["_legacy/**", "tests/**/*.e2e.test.ts"],
  },
});
