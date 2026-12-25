import { readFileSync } from "node:fs";
import path from "node:path";
import { defineCommand, runMain } from "citty";

function getPackageVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back when package metadata is unavailable
  }
  return "0.0.0";
}

const version = getPackageVersion();

const main = defineCommand({
  meta: {
    name: "up",
    version,
    description: "Utoo pack cli",
  },
  subCommands: {
    build: () => import("./commands/build").then((module) => module.default),
    dev: () => import("./commands/dev").then((module) => module.default),
    analyze: () =>
      import("./commands/analyze").then((module) => module.default),
  },
});

export const run = async (rawArgs = process.argv.slice(2)) => {
  // Citty logs the version through Consola, which adds a [log] prefix in CI.
  if (rawArgs.length === 1 && rawArgs[0] === "--version") {
    process.stdout.write(`${version}\n`);
    return;
  }

  // Citty runs parent handlers after subcommands and treats option values as
  // subcommand names. Dispatch replay separately so it never starts a capture.
  if (rawArgs[0] === "analyze" && rawArgs[1] === "export") {
    const { default: exportAnalyze } = await import("./commands/analyzeExport");
    return runMain(exportAnalyze, { rawArgs: rawArgs.slice(2) });
  }
  return runMain(main, { rawArgs });
};
