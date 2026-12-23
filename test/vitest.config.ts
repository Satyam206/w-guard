import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Test files share one database when TEST_DATABASE_URL is set, so they must not run in parallel.
    fileParallelism: false,
    // A remote Postgres adds a network round trip to every query; the default 5s is too tight.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
