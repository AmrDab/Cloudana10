import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // .txt imports are their text, as wrangler bundles them (src/agent-docs.ts).
  plugins: [
    {
      name: "txt-as-text",
      enforce: "pre",
      load(id) {
        const file = id.split("?")[0];
        if (file.endsWith(".txt")) return `export default ${JSON.stringify(readFileSync(file, "utf8"))};`;
      },
    },
  ],
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
