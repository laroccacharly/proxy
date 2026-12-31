import tsLint, { defineConfig } from "ts-lint/config"

export default defineConfig({
  extends: [tsLint],
  overrides: [
    {
      // Worker entry point, pack script and client factory are runtime boundaries.
      files: ["src/worker/index.ts", "src/deploy/pack-client.ts", "client/index.ts"],
      rules: { "effecttsgo/strict-effect-provide": "off" },
    },
    {
      // Bun test callbacks and fake servers exercise Promise-based APIs.
      files: ["test/**/*.ts"],
      rules: { "effecttsgo/async-function": "off" },
    },
  ],
})
