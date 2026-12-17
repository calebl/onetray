import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd (Miniflare) with a local D1 and the AccountPoller Durable Object.
// Nothing reaches the network: every Basecamp and Access call is answered by test/fake-basecamp.ts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            OWNER_EMAIL: "owner@example.com",
            ACCESS_AUD: "test-aud",
            ACCESS_TEAM_DOMAIN: "team.example.com",
            // A fixed test key (base64 of 32 bytes); production uses a Worker secret.
            TOKEN_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      exclude: ["test/web/**", "node_modules/**"],
      // The workers pool cannot collect V8 coverage, so `npm run coverage` uses Istanbul.
      coverage: {
        provider: "istanbul" as const,
        include: ["src/**"],
        reporter: ["text", "text-summary", "json-summary"],
        reportsDirectory: "./coverage/worker",
      },
    },
  };
});
