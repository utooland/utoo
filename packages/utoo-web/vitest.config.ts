import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const utooDir = path.resolve(__dirname, "src/utoo");
const utooEntry = path.resolve(utooDir, "index.js");
const utooStub = path.resolve(__dirname, "tests/utooWasmStub.ts");

export default defineConfig({
  resolve: {
    alias: {
      "@utoo/pack-shared": path.resolve(
        __dirname,
        "../pack-shared/src/index.ts",
      ),
    },
  },
  plugins: [
    {
      name: "utoo-wasm-stub",
      enforce: "pre",
      resolveId(source, importer) {
        if (fs.existsSync(utooEntry) || !importer || !source.startsWith(".")) {
          return null;
        }
        const resolved = path.resolve(path.dirname(importer), source);
        if (resolved === utooDir || resolved === utooEntry) {
          return utooStub;
        }
        return null;
      },
    },
  ],
});
