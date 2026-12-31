import assert from "node:assert/strict";
import { on, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { ConfigComplete, TurbopackUpdate } from "@utoo/pack-shared";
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

function findList(source: "entry" | "dynamic", route?: string) {
  const file = fs.readdirSync(dist).find((file) => {
    if (route && !file.startsWith(`${route}_`)) return false;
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
      yield batch.map((update) => {
        // A restart is a failure even after the initial catch-up.
        assert.equal(update.type, "partial", JSON.stringify(update));
        return update.instruction;
      });
    }
    throw new Error("HMR closed before delivering the source edit");
  } finally {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close();
      await once(ws, "close");
    }
  }
}

async function checkLazyUpdates(
  origin: string,
  listPath: string,
  before: ChunkList,
  after: ChunkList,
) {
  let caughtUp = false;
  for await (const batch of updates(origin, listPath, before.version)) {
    if (batch === "built") continue;
    const merged = batch.flatMap((item) => item.merged ?? []);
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
  for await (const batch of updates(origin, listPath, version)) {
    if (batch === "built") {
      // Wait until the initial subscription has established its baseline.
      if (!marker) {
        marker = "ADD_IMPORT";
        writeRoute("a", marker);
      }
      continue;
    }
    const merged = batch.flatMap((item) => item.merged ?? []);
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

function writeStyles() {
  fs.writeFileSync(path.join(project, "shared.css"), ".shared { color: red }");
  fs.writeFileSync(
    path.join(project, "button.css"),
    ".button { color: var(--accent) } :root { --accent: red }",
  );
  for (const route of ["b", "c"]) {
    const override = route === "b" ? " :root { --accent: blue }" : "";
    fs.writeFileSync(
      path.join(project, `${route}.css`),
      `.${route} { color: blue }${override}`,
    );
    fs.writeFileSync(
      path.join(project, `${route}.js`),
      `import "./shared.css"; import "./button.css"; import "./${route}.css";`,
    );
  }
}

async function checkStyles(
  origin: string,
  grouped: boolean,
  activate?: (route: string) => Promise<string>,
) {
  const read = (file: string) => fs.readFileSync(path.join(dist, file), "utf8");
  const selectors = (files: string[]) =>
    files.flatMap((file) =>
      Array.from(read(file).matchAll(/\.([a-z]+)\s*\{/g), (match) => match[1]),
    );
  const loaded = new Set<string>();
  for (const route of ["b", "c"]) {
    await activate?.(route);
    // Track URLs at first load, as a browser would when C activates after B.
    const { chunks } = readList(read(findList("dynamic", route)));
    const files = Array.from(chunks).filter((file) => file.endsWith(".css"));
    assert.deepEqual(selectors(files), ["shared", "button", route]);
    for (const file of files) loaded.add(file);
  }
  assert.deepEqual(
    selectors([...loaded]),
    grouped
      ? ["shared", "button", "b", "c"]
      : ["shared", "button", "b", "shared", "button", "c"],
  );
  // Only B overrides the global accent. With per-group CSS, C must still
  // reapply the base value after B, even when production uses strict grouping.
  if (!grouped) {
    const accents = [...loaded].flatMap((file) =>
      Array.from(
        read(file).matchAll(/--accent:\s*(\w+)/g),
        (match) => match[1],
      ),
    );
    assert.deepEqual(accents, ["red", "blue", "red"]);
  }
  const listPath = findList("dynamic", "b");
  const { version } = readList(read(listPath));
  const [file] = loaded;
  const url = `${origin}/${file}`;
  const response = await fetch(url);
  assert.equal(
    response.headers.get("cache-control"),
    grouped ? "no-cache" : null,
  );
  assert.match(await response.text(), /color:\s*red/);
  let edited = false;
  for await (const batch of updates(origin, listPath, version)) {
    if (batch === "built") {
      if (edited) continue;
      edited = true;
      // Crossing the production merge limit must not replace the shared
      // stylesheet with new files appended after the route overrides.
      fs.writeFileSync(
        path.join(project, "shared.css"),
        `.shared { color: green; --large: ${"x".repeat(150_000)} }`,
      );
      continue;
    }
    assert.deepEqual(batch, [
      { type: "ChunkListUpdate", chunks: { [file]: { type: "total" } } },
    ]);
    const updated = await fetch(url);
    assert.match(await updated.text(), /color:\s*green/);
    return;
  }
}

function writeProject(fallback: boolean, css: boolean) {
  if (fallback) {
    fs.writeFileSync(path.join(project, "a.js"), 'export const a = "A";');
  }
  fs.writeFileSync(
    path.join(project, "index.js"),
    fallback
      ? 'globalThis.routes = [() => import("./a"), () => import("./b"), () => import("./c")];'
      : 'globalThis.routes = [() => import("./b"), () => import("./c")];',
  );
  if (css) return writeStyles();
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
  const cachedCss = process.argv[3] === "css-cache";
  const css: Pick<ConfigComplete, "devServer" | "optimization"> | undefined =
    process.argv[3] === "css" || cachedCss
      ? JSON.parse(process.argv[4])
      : undefined;
  if (
    seed ||
    fallback ||
    (css && !fs.existsSync(path.join(project, "index.js")))
  ) {
    writeProject(fallback, !!css);
  }
  const handle = await serve(
    {
      buildId: "serve-lazy-hmr",
      config: {
        entry: [{ import: "./index.js", name: "main" }],
        output: { path: "./dist", clean: true },
        devServer: {
          hot: true,
          ...(css
            ? { dynamicHmrChunkLists: !cachedCss, ...css.devServer }
            : { lazyDynamicImports: !fallback }),
        },
        optimization: css?.optimization,
        persistentCaching: css ? cachedCss : !fallback,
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
    if (cachedCss) {
      // Subscribe before shutdown so the old session has tracked the CSS paths.
      // Only the sharing flag changes between processes.
      const listPath = findList("entry");
      const { chunks, version } = readList(await get(listPath));
      for await (const batch of updates(origin, listPath, version)) {
        if (batch === "built") break;
      }
      const styles = await Promise.all(
        chunks.filter((file) => file.endsWith(".css")).map(get),
      );
      const copies = styles.filter((style) => style.includes(".button"));
      assert.equal(copies.length, css?.devServer?.shareAsyncCss ? 1 : 2);
      console.log("__CSS_CACHE_READY__");
      return;
    }
    const manifests = fs
      .readdirSync(dist)
      .filter(
        (file) => file.endsWith(".js") && file.includes("lazy-compilation-"),
      );
    function activate(route: string) {
      const file = manifests.find((file) => file.startsWith(`${route}_`));
      assert(
        file,
        `Missing lazy manifest for ${route}: ${manifests.join(", ")}`,
      );
      return get(file);
    }
    if (css) {
      await checkStyles(
        origin,
        css.devServer?.shareAsyncCss === true,
        css.devServer?.lazyDynamicImports ? activate : undefined,
      );
      console.log("__CSS_HMR_RECEIVED__");
      return;
    }

    // Let B finish loading, then activate C before B's subscription arrives.
    // C moves the shared module from B's chunk into a new shared chunk.
    await activate("b");
    const listPath = findList("dynamic");
    const before = readList(await get(listPath));
    await activate("c");
    const after = readList(await get(listPath));
    assert.notEqual(before.version, after.version);
    assert.equal(before.chunks.length, 1);
    assert.equal(after.chunks.length, 2);
    await checkLazyUpdates(origin, listPath, before, after);
    console.log("__LAZY_HMR_EDIT_RECEIVED__");
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
