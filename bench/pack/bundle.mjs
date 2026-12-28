// Assemble a relocatable npm workspace on the build runner. Never copy the
// checkout's node_modules, which may contain absolute links or cached results.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cases, checkRoot } from "./cases.mjs";

checkRoot();
const [output] = process.argv.slice(2);
assert(
  output,
  "Usage: node bench/pack/bundle.mjs <archive.tar.gz|--refresh-lock>",
);
const refresh = output === "--refresh-lock";
const lock = "bench/pack/runtime-lock.json";
const packages = ["packages/pack", "packages/pack-cli", "packages/pack-shared"];
const examples = [
  ...new Set(cases.map(({ example }) => `examples/${example}`)),
];
const stage = mkdtempSync(join(tmpdir(), "pack-runtime-"));

function copy(file) {
  cpSync(file, join(stage, file), { recursive: true });
}

try {
  const workspaces = [...packages, ...examples].sort();
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify({ name: "pack-bench", private: true, workspaces }),
  );
  for (const dir of workspaces) {
    const manifest = `${dir}/package.json`;
    copy(manifest);
    // The examples need their loaders. Pack's compilers are build-only.
    if (packages.includes(dir)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      delete pkg.devDependencies;
      writeFileSync(join(stage, manifest), JSON.stringify(pkg));
    }
  }
  const stagedLock = join(stage, "package-lock.json");
  if (!refresh || existsSync(lock)) cpSync(lock, stagedLock);
  execFileSync(
    "npm",
    [
      ...(refresh ? ["install", "--package-lock-only"] : ["ci"]),
      "--include=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
      "--registry=https://registry.npmjs.org/",
    ],
    { cwd: stage, stdio: "inherit" },
  );
  if (refresh) {
    cpSync(stagedLock, lock);
  } else {
    for (const dir of packages) copy(`${dir}/cjs`);
    copy("packages/pack-cli/bin");
    for (const dir of examples) {
      for (const file of ["src", "index.html", "utoopack.json"]) {
        copy(`${dir}/${file}`);
      }
      if (existsSync(`${dir}/tsconfig.json`)) copy(`${dir}/tsconfig.json`);
    }
    for (const file of [
      "cases.mjs",
      "prepare.mjs",
      "verify.mjs",
      "summary.mjs",
      "codspeed.yml",
    ]) {
      copy(`bench/pack/${file}`);
    }
    execFileSync("tar", ["-czf", resolve(output), "-C", stage, "."], {
      stdio: "inherit",
    });
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
