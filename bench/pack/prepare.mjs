import assert from "node:assert/strict";
import {
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import {
  caseConfig,
  cases,
  checkedPath,
  checkRoot,
  workDir,
} from "./cases.mjs";

// Fixture-local dependencies can differ from the versions hoisted at the root.
// Copy on write where supported. A directory symlink would also forward writes.
function copyTree(source, destination, dependencies = false) {
  cpSync(source, destination, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter(path) {
      const name = basename(path);
      if (name.startsWith(".")) return false;
      if (!dependencies && (name === "dist" || name === "node_modules")) {
        return false;
      }
      const stat = lstatSync(path);
      assert(!stat.isSymbolicLink(), `Unexpected symlink: ${path}`);
      return (
        stat.isDirectory() ||
        (stat.isFile() && (dependencies || /\.(tsx|less|svg|png)$/.test(name)))
      );
    },
  });
}

checkRoot();
checkedPath("bench/pack");
mkdirSync(workDir, { recursive: true });
checkedPath(workDir);

for (const scenario of cases) {
  const source = checkedPath(`examples/${scenario.example}`);
  const project = `${workDir}/${scenario.name}`;
  const config = caseConfig(scenario);

  // Remove only the known projects. rmSync unlinks any stale symlinks.
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project);
  for (const file of ["index.html", "package.json", "tsconfig.json"]) {
    const input = `${source}/${file}`;
    if (
      file === "tsconfig.json" &&
      !lstatSync(input, { throwIfNoEntry: false })
    ) {
      continue;
    }
    cpSync(checkedPath(input), `${project}/${file}`);
  }
  copyTree(`${source}/src`, `${project}/src`);
  if (lstatSync(`${source}/node_modules`, { throwIfNoEntry: false })) {
    copyTree(`${source}/node_modules`, `${project}/node_modules`, true);
  }
  writeFileSync(
    `${project}/utoopack.json`,
    `${JSON.stringify(config, null, 2)}\n`,
  );
  console.log(`Prepared ${project}`);
}
