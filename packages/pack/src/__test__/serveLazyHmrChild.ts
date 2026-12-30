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

function findList(source: "entry" | "dynamic") {
  const file = fs.readdirSync(dist).find((file) => {
    // The proxy list also carries the activation key in its filename.
    if (!file.endsWith(".js") || file.includes("lazy-compilation-"))
      return false;
    const code = fs.readFileSync(path.join(dist, file), "utf8");
    return (
      code.startsWith('(globalThis["TURBOPACK_CHUNK_LISTS"]') &&
      readList(code).source === source
    );
  });
  assert(file, `Missing ${source} HMR list`);
  return file;
}

async function* updates(origin: string, listPath: string, version: string) {
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/turbopack-hmr", {
    origin,
  });
  try {
    const messages = on(ws, "message", { signal: AbortSignal.timeout(12_000) });
    await once(ws, "open");
    ws.send(
      JSON.stringify({
        type: "turbopack-subscribe",
        path: listPath,
        version,
      }),
    );
    for await (const [bytes] of messages) {
      const message = JSON.parse(bytes.toString());
      assert.notEqual(message.action, "reload");
      if (message.action === "built") yield "built" as const;
      if (message.action !== "turbopack-message") continue;
      const batch = (message.data as TurbopackUpdate[]).filter(
        (update) => update.resource.path === listPath,
      );
      if (!batch.length) continue;
      yield batch.flatMap((update) => {
        // A restart is a failure even after the initial catch-up.
        assert.equal(update.type, "partial", JSON.stringify(update));
        return update.instruction.merged ?? [];
      });
    }
    throw new Error("HMR closed before delivering the source edit");
  } finally {
    ws.terminate();
  }
}

async function checkLazyUpdates(
  origin: string,
  listPath: string,
  before: ChunkList,
  after: ChunkList,
) {
  let caughtUp = false;
  for await (const merged of updates(origin, listPath, before.version)) {
    if (merged === "built") continue;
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
      return;
    }
  }
}

async function checkFallback(origin: string) {
  const listPath = findList("entry");
  const { chunks, version } = readList(
    fs.readFileSync(path.join(dist, listPath), "utf8"),
  );
  // B and C already share a chunk. A needs its factory without changing that chunk.
  const shared = chunks.filter((file) =>
    fs.readFileSync(path.join(dist, file), "utf8").includes("SHARED_FACTORY"),
  );
  assert.equal(shared.length, 1);
  let marker = "";
  for await (const merged of updates(origin, listPath, version)) {
    if (merged === "built") {
      // Wait until the initial subscription has established its baseline.
      if (!marker) {
        marker = "ADD_IMPORT";
        writeRoute("a", marker);
      }
      continue;
    }
    const entries = merged.flatMap((item) => Object.values(item.entries ?? {}));
    if (!marker || !entries.some(({ code }) => code.includes(marker))) continue;
    const fallbacks = entries.filter((entry) => entry.fallback !== undefined);
    if (marker === "ADD_IMPORT") {
      assert.equal(fallbacks.length, 1);
      assert.equal(fallbacks[0].fallback, shared[0]);
      assert.match(fallbacks[0].code, /SHARED_FACTORY/);
      assert(!merged.some((item) => item.chunks?.[shared[0]]));
      marker = "ORDINARY_EDIT";
      writeRoute("a", marker);
    } else {
      assert.deepEqual(fallbacks, []);
      return;
    }
  }
}

function writeProject(fallback: boolean) {
  if (fallback) {
    fs.writeFileSync(path.join(project, "a.js"), 'export const a = "A";');
  }
  fs.writeFileSync(
    path.join(project, "index.js"),
    fallback
      ? 'globalThis.routes = [() => import("./a"), () => import("./b"), () => import("./c")];'
      : 'globalThis.routes = [() => import("./b"), () => import("./c")];',
  );
  fs.writeFileSync(
    path.join(project, "shared.js"),
    'export const value = "SHARED_FACTORY";',
  );
  writeRoute("b");
  writeRoute("c");
}

async function main() {
  const seed = process.argv[3] === "seed";
  const fallback = process.argv[3] === "fallback";
  if (seed || fallback) writeProject(fallback);
  const handle = await serve(
    {
      buildId: "serve-lazy-hmr",
      config: {
        entry: [{ import: "./index.js", name: "main" }],
        output: { path: "./dist", clean: true },
        devServer: fallback
          ? { hot: true }
          : { hot: true, lazyDynamicImports: true },
        persistentCaching: !fallback,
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
    const origin = `http://127.0.0.1:${handle.port}`;
    if (fallback) {
      await checkFallback(origin);
      console.log("__HMR_FALLBACK_RECEIVED__");
      return;
    }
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
    const listPath = findList("dynamic");
    const before = readList(await get(listPath));
    // Warm the same route in both processes. A fresh in-memory index must
    // serve the cached route and supply its version for a delayed subscription.
    const chunk = await get(before.chunks[0]);
    assert.match(chunk, /SHARED_FACTORY/);
    if (seed) {
      console.log(`__SEEDED_LIST__${before.version}`);
      return;
    }
    assert.equal(before.version, process.argv[4]);
    await get(c);
    const after = readList(await get(listPath));
    assert.notEqual(before.version, after.version);
    assert.equal(before.chunks.length, 1);
    assert.equal(after.chunks.length, 2);
    await checkLazyUpdates(origin, listPath, before, after);
    const edited = readList(await get(listPath));
    assert.notEqual(edited.version, after.version);
    const sources = await Promise.all(edited.chunks.map(get));
    assert(sources.some((source) => source.includes(editMarker)));
    console.log("__LAZY_HMR_EDIT_RECEIVED__");
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
