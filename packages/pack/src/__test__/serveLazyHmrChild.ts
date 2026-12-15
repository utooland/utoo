import assert from "node:assert/strict";
import { on, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { TurbopackUpdate } from "@utoo/pack-shared";
import WebSocket from "ws";
import { serve } from "../index";

const project = process.argv[2];
const dist = path.join(project, "dist");
const editMarker = "LAZY_HMR_AFTER_EDIT";

function writeRoute(route: string, marker = route) {
  fs.writeFileSync(
    path.join(project, `${route}.js`),
    `import { value } from "./shared"; export const ${route} = value + "${marker}";`,
  );
}

type ChunkList = { source: string; version: string; chunks: string[] };

function readList(code: string): ChunkList {
  const lists: ChunkList[] = [];
  vm.runInNewContext(code, { TURBOPACK_CHUNK_LISTS: lists });
  assert.equal(lists.length, 1);
  return lists[0];
}

async function checkUpdates(
  origin: string,
  listPath: string,
  before: ChunkList,
  after: ChunkList,
) {
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/turbopack-hmr");
  try {
    const messages = on(ws, "message", { signal: AbortSignal.timeout(12_000) });
    await once(ws, "open");
    ws.send(
      JSON.stringify({
        type: "turbopack-subscribe",
        path: listPath,
        version: before.version,
      }),
    );
    let caughtUp = false;
    for await (const [bytes] of messages) {
      const message = JSON.parse(bytes.toString());
      assert.notEqual(message.action, "reload");
      if (message.action !== "turbopack-message") continue;
      let edited = false;
      for (const update of message.data as TurbopackUpdate[]) {
        if (update.resource.path !== listPath) continue;
        // A restart is a failure even after the initial catch-up.
        assert.equal(update.type, "partial", JSON.stringify(update));
        const merged = update.instruction.merged ?? [];
        if (!caughtUp) {
          const chunks = new Map(
            merged.flatMap((item) => Object.entries(item.chunks ?? {})),
          );
          assert.equal(chunks.get(before.chunks[0])?.type, "deleted");
          for (const file of after.chunks) {
            assert.equal(chunks.get(file)?.type, "added");
          }
          caughtUp = true;
          writeRoute("b", editMarker);
        } else if (
          merged.some((item) =>
            Object.values(item.entries ?? {}).some(({ code }) =>
              code.includes(editMarker),
            ),
          )
        ) {
          edited = true;
        }
      }
      if (edited) return;
    }
    throw new Error("HMR closed before delivering the source edit");
  } finally {
    ws.terminate();
  }
}

function writeProject() {
  fs.writeFileSync(
    path.join(project, "index.js"),
    'globalThis.routes = [() => import("./b"), () => import("./c")];',
  );
  fs.writeFileSync(
    path.join(project, "shared.js"),
    'export const value = "shared";',
  );
  writeRoute("b");
  writeRoute("c");
}

async function main() {
  const seed = process.argv[3] === "seed";
  if (seed) writeProject();
  const handle = await serve(
    {
      buildId: "serve-lazy-hmr",
      config: {
        entry: [{ import: "./index.js", name: "main" }],
        output: { path: "./dist", clean: true },
        devServer: {
          hot: true,
          lazyDynamicImports: true,
          dynamicHmrChunkLists: true,
        },
        persistentCaching: true,
        cacheDirectory: path.join(project, ".cache"),
        sourceMaps: false,
        stats: false,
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
    },
  );
  try {
    if (seed) return;
    const origin = `http://127.0.0.1:${handle.port}`;
    async function get(file: string) {
      const response = await fetch(`${origin}/${file}`);
      assert.equal(response.status, 200, file);
      return response.text();
    }
    const manifests = fs
      .readdirSync(dist)
      .filter(
        (file) => file.endsWith(".js") && file.includes("lazy-compilation-"),
      );
    const b = manifests.find((file) => file.startsWith("b_"));
    const c = manifests.find((file) => file.startsWith("c_"));
    assert(b && c, `Missing lazy manifests: ${manifests.join(", ")}`);

    // Let B finish loading, then activate C before B's subscription arrives.
    // C moves the shared module from B's chunk into a new shared chunk.
    await get(b);
    const listPath = fs.readdirSync(dist).find((file) => {
      // The proxy list also carries the activation key in its filename.
      if (!file.endsWith(".js") || file.includes("lazy-compilation-"))
        return false;
      const code = fs.readFileSync(path.join(dist, file), "utf8");
      return (
        code.startsWith('(globalThis["TURBOPACK_CHUNK_LISTS"]') &&
        readList(code).source === "dynamic"
      );
    });
    assert(listPath, "Missing B's dynamic HMR list");
    const before = readList(await get(listPath));
    await get(c);
    const after = readList(await get(listPath));
    assert.notEqual(before.version, after.version);
    assert.equal(before.chunks.length, 1);
    assert.equal(after.chunks.length, 2);
    await checkUpdates(origin, listPath, before, after);
    console.log("__LAZY_HMR_EDIT_RECEIVED__");
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
