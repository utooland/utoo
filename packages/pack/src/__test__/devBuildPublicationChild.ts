import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type DevServerBuildContext, serve } from "../commands/dev";

const project = process.argv[2];
const client = path.join(project, "client.js");
const server = path.join(project, "server.js");

// Read the entry's emitted JS via its stats while the publication is held.
// Dev filenames can stay stable across edits.
function outputSource(target: "client" | "server", entry: string = target) {
  const dir = path.join(project, "dist", target);
  const stats = JSON.parse(
    fs.readFileSync(path.join(dir, "stats.json"), "utf8"),
  );
  const assets: Array<string | { name: string }> =
    stats.entrypoints[entry].assets;
  return assets
    .map((asset) => (typeof asset === "string" ? asset : asset.name))
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n");
}

function outputMarker(target: "client" | "server") {
  return outputSource(target).match(/PUBLICATION_(?:CLIENT|SERVER)_\d+/)?.[0];
}

async function main() {
  fs.writeFileSync(client, 'console.log("PUBLICATION_CLIENT_1")');
  fs.writeFileSync(server, 'import "missing-server-dependency";');
  const published: Array<{
    context: DevServerBuildContext;
    client?: string;
    server?: string;
  }> = [];
  const start = () =>
    serve(
      {
        tracing: false,
        config: {
          entry: [{ name: "client", import: "./client.js" }],
          output: { path: "./dist/client" },
          server: {
            entry: [{ name: "server", import: "./server.js" }],
            output: { path: "./dist/server" },
          },
          persistentCaching: true,
          stats: true,
        },
      },
      project,
      project,
      {
        hostname: "127.0.0.1",
        port: 0,
        returnHandle: true,
        handleSignals: false,
        logServerInfo: false,
        onBuild(context) {
          published.push({
            context,
            client: outputMarker("client"),
            server: outputMarker("server"),
          });
        },
      },
    );
  await assert.rejects(start, /missing-server-dependency/);
  assert.equal(published.length, 0);
  fs.writeFileSync(server, 'export const marker = "PUBLICATION_SERVER_1"');
  const handle = await start();
  try {
    assert.deepEqual(published[0].context.changedTargets, ["client", "server"]);
    assert.equal(published[0].context.revision, 1);
    assert.equal(published[0].client, "PUBLICATION_CLIENT_1");
    assert.equal(published[0].server, "PUBLICATION_SERVER_1");
    async function nextPublication(
      target: "client" | "server",
      marker: string,
    ) {
      const index = published.length;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const batch = published
          .slice(index)
          .find((item) => item[target] === marker);
        if (batch) {
          assert.deepEqual(batch.context.changedTargets, [target]);
          return;
        }
        await delay(20);
      }
      throw new Error(`Missing ${marker} in ${JSON.stringify(published)}`);
    }
    fs.writeFileSync(client, 'console.log("PUBLICATION_CLIENT_2")');
    await nextPublication("client", "PUBLICATION_CLIENT_2");
    fs.writeFileSync(server, 'export const marker = "PUBLICATION_SERVER_2"');
    await nextPublication("server", "PUBLICATION_SERVER_2");
    const lastSuccessful = published.length;
    const log = console.error;
    let sawError = false;
    console.error = (...args: unknown[]) => {
      if (
        args.some((message) =>
          String(message).includes("missing-rebuild-dependency"),
        )
      )
        sawError = true;
      log(...args);
    };
    try {
      fs.writeFileSync(server, 'import "missing-rebuild-dependency";');
      const deadline = Date.now() + 10_000;
      while (!sawError && Date.now() < deadline) await delay(20);
      assert(sawError, "Expected the native compilation diagnostic");
      assert.equal(published.length, lastSuccessful);
      fs.writeFileSync(server, 'export const marker = "PUBLICATION_SERVER_3"');
      await nextPublication("server", "PUBLICATION_SERVER_3");
    } finally {
      console.error = log;
    }
  } finally {
    await handle.close();
  }
}

async function serverFunctions() {
  const write = (file: string, source: string) =>
    fs.writeFileSync(path.join(project, file), source);
  const action = (version: number) =>
    write(
      "db.js",
      `"use server";
      import { DatabaseSync } from "node:sqlite";
      import { shared } from "./shared";
      export async function query() {
        return new DatabaseSync(":memory:").prepare("SELECT ${version} AS server_value").get() + shared;
      }`,
    );
  const ui = (version: number) =>
    write(
      "client.js",
      `import { query } from "./db";
      import { shared } from "./shared";
      console.log("BROWSER_${version}", query, shared);`,
    );
  const shared = (version: number) =>
    write("shared.js", `export const shared = "SHARED_${version}";`);
  write("sql-only.js", 'console.log("SQL_ONLY");');
  write("ui-only.js", 'console.log("UI_ONLY");');
  write("sibling.js", 'console.log("SECOND_CLIENT");');
  write("server.js", 'import { query } from "./db"; globalThis.query = query;');
  write(
    "proxy.js",
    "export function createServerReference(id) { return () => id; }",
  );
  write(
    "register.js",
    "export function registerServerReference(fn) { return fn; }",
  );
  action(1);
  ui(1);
  shared(1);

  const changes: DevServerBuildContext["changedTargets"][] = [];
  const handle = await serve(
    {
      tracing: false,
      config: {
        entry: [
          { name: "client", import: "./client.js" },
          { name: "sibling", import: "./sibling.js" },
        ],
        output: { path: "./dist/client" },
        server: {
          entry: [{ name: "server", import: "./server.js" }],
          function: {
            clientProxy: "./proxy.js",
            serverRegister: "./register.js",
          },
          output: { path: "./dist/server" },
        },
        stats: true,
      },
    },
    project,
    project,
    {
      hostname: "127.0.0.1",
      port: 0,
      returnHandle: true,
      handleSignals: false,
      logServerInfo: false,
      onBuild({ changedTargets }) {
        changes.push(changedTargets);
      },
    },
  );
  try {
    async function edit(update: () => void, expected: string[]) {
      const start = changes.length;
      update();
      const deadline = Date.now() + 10_000;
      // Independent subscriptions can publish together or in either order.
      const targets = () => changes.slice(start).flat().sort();
      while (targets().length < expected.length && Date.now() < deadline) {
        await delay(20);
      }
      assert.deepEqual(targets(), expected);
    }
    assert.deepEqual(changes, [["client", "server"]]);
    const initialClient = outputSource("client");
    const sibling = outputSource("client", "sibling");
    assert.match(sibling, /SECOND_CLIENT/);
    await edit(() => action(2), ["server"]);
    assert.equal(outputSource("client"), initialClient);
    const nextServer = outputSource("server");
    assert.match(nextServer, /SELECT 2 AS server_value/);
    await edit(() => ui(2), ["client"]);
    assert.equal(outputSource("server"), nextServer);
    assert.match(outputSource("client"), /BROWSER_2/);

    // Adding an edge invalidates the graph, while the other target and an
    // unrelated sibling entry must keep their previous outputs.
    const addImport = (file: string, dependency: string) =>
      fs.appendFileSync(
        path.join(project, file),
        `\nimport "./${dependency}";`,
      );
    const beforeSqlImport = outputSource("client");
    await edit(() => addImport("db.js", "sql-only"), ["server"]);
    assert.equal(outputSource("client"), beforeSqlImport);
    const withSqlImport = outputSource("server");
    assert.match(withSqlImport, /SQL_ONLY/);
    await edit(() => addImport("client.js", "ui-only"), ["client"]);
    assert.equal(outputSource("server"), withSqlImport);
    assert.match(outputSource("client"), /UI_ONLY/);

    await edit(() => shared(2), ["client", "server"]);
    assert.match(outputSource("server"), /SHARED_2/);
    assert.match(outputSource("client"), /SHARED_2/);
    assert.doesNotMatch(
      outputSource("client"),
      /node:sqlite|server_value|SQL_ONLY/,
    );
    assert.doesNotMatch(outputSource("server"), /UI_ONLY/);
    assert.equal(outputSource("client", "sibling"), sibling);
  } finally {
    await handle.close();
  }
}

(process.argv[3] === "functions" ? serverFunctions() : main()).then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
