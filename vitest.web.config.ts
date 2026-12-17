import { defineConfig } from "vitest/config";

// The browser page's tests run in plain Node (public/app.js imported as a module with a stand-in DOM), not in workerd.
export default defineConfig({
  test: {
    include: ["test/web/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "istanbul",
      include: ["public/**/*.js"],
      reporter: ["text", "text-summary", "json-summary"],
      reportsDirectory: "./coverage/web",
    },
  },
});
