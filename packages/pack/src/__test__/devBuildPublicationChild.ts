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
function outputMarker(target: "client" | "server") {
  const dir = path.join(project, "dist", target);
  const stats = JSON.parse(
    fs.readFileSync(path.join(dir, "stats.json"), "utf8"),
  );
  const assets: Array<string | { name: string }> =
    stats.entrypoints[target].assets;
  return assets
    .map((asset) => (typeof asset === "string" ? asset : asset.name))
    .filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n")
    .match(/PUBLICATION_(?:CLIENT|SERVER)_\d+/)?.[0];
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

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
