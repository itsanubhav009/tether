import { defineConfig } from "vitest/config";

// Every test file talks to the same real Postgres database and truncates tables
// in beforeEach, so files must not run in parallel against each other.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ["test/**/*.test.ts"],
  },
});
