import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const cases = [
  {
    name: "react-no-cache",
    example: "with-react",
    persistentCaching: false,
    minify: false,
  },
  {
    name: "antd-no-cache",
    example: "with-antd",
    persistentCaching: false,
    minify: false,
  },
  {
    name: "antd-minify",
    example: "with-antd",
    persistentCaching: false,
    minify: true,
  },
  {
    name: "antd-warm",
    example: "with-antd",
    persistentCaching: true,
    minify: false,
  },
];

export const workDir = "bench/pack/.work";
// Pack resolves this relative to each individual project.
export const cacheDirectory = ".turbopack";

export function checkRoot() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  assert.equal(process.cwd(), resolve(root), "Run from the repository root");
}

export function checkedPath(path) {
  assert.equal(
    realpathSync(path),
    resolve(path),
    `Unexpected symlink: ${path}`,
  );
  return path;
}

export function caseConfig({ name, example, persistentCaching, minify }) {
  const path = checkedPath(`examples/${example}/utoopack.json`);
  const config = JSON.parse(readFileSync(path, "utf8"));
  delete config.$schema;
  // HtmlPlugin resolves templates from the CLI's cwd, unlike entry imports.
  config.entry[0].html.template = `${workDir}/${name}/index.html`;
  config.output = { ...config.output, path: "./dist", clean: true };
  config.optimization = { ...config.optimization, minify };
  return { ...config, persistentCaching, cacheDirectory };
}
