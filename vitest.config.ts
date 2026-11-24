import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    include: ["tests/**/*.spec.ts"],
    // lets tests force garbage collection (`gc()`), for leak checks
    poolOptions: {
      forks: { execArgv: ["--expose-gc"] },
      threads: { execArgv: ["--expose-gc"] },
    },
    typecheck: {
      enabled: true,
      include: ["tests/**/*.spec.ts"], // Targets your exact test files
      tsconfig: "./tsconfig.spec.json",
    },
  },
});
