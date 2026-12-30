const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const outputDir = path.join(__dirname, "output");
const runtimeFile = fs
  .readdirSync(outputDir)
  .find((file) => file.startsWith("turbopack-") && file.endsWith(".js"));
assert.ok(runtimeFile, "expected a browser runtime entry");

const mainBase = "https://main.example/assets/";
const childBase = "https://child.example/assets/";
const overrideBase = "https://main.example/new-assets/";
const requestedScripts = [];
const requestedStyles = [];
const headLinks = [];
const bodyLinks = [];
const bodyScripts = [];
function existingLink(href, rel = "stylesheet", attrs = {}) {
  return {
    href: new URL(href, document.baseURI).href,
    getAttribute: (name) => ({ href, rel, ...attrs })[name],
  };
}
let context;

const document = {
  baseURI: mainBase + "index.html",
  getElementsByTagName(tag) {
    if (tag === "script") return bodyScripts;
    return tag === "link" ? [...headLinks, ...bodyLinks] : [];
  },
  currentScript: null,
  querySelectorAll: () => [],
  createElement(tagName) {
    return {
      tagName,
      getAttribute(name) {
        return this[name];
      },
      addEventListener() {},
      remove() {},
    };
  },
  head: {
    getElementsByTagName: (tag) => (tag === "link" ? headLinks : []),
    appendChild(element) {
      if (element.tagName === "link") {
        requestedStyles.push(element.href);
        element.onload();
        return;
      }
      if (element.tagName !== "script") {
        throw new Error(`unexpected element: ${element.tagName}`);
      }
      requestedScripts.push(element.src);
      const filename = path.basename(new URL(element.src).pathname);
      const source = fs.readFileSync(path.join(outputDir, filename), "utf8");
      const previousScript = document.currentScript;
      document.currentScript = element;
      try {
        vm.runInContext(source, context, { filename });
      } finally {
        document.currentScript = previousScript;
      }
    },
  },
};

context = vm.createContext({
  console,
  document,
  publicPath: mainBase,
  URL,
  setTimeout,
  clearTimeout,
});
context.self = context;
document.currentScript = {
  src: mainBase + runtimeFile,
  getAttribute(name) {
    return this[name];
  },
};
vm.runInContext(fs.readFileSync(path.join(outputDir, runtimeFile), "utf8"), context, {
  filename: runtimeFile,
});

async function waitForEntry() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (context.__runtimePublicPathTest) return context.__runtimePublicPathTest;
    await new Promise(setImmediate);
  }
  throw new Error("runtime entry did not execute");
}

async function main() {
  const api = await waitForEntry();
  const initialRequestCount = requestedScripts.length;
  assert.ok(initialRequestCount > 0, "expected the entry chunk to load");

  // The entry script may already be loading in the body. Register it after
  // the runtime requests it, as an async script would in the browser.
  bodyScripts.push({
    getAttribute: (name) => name === "src" ? mainBase + "initial-body.js" : null,
    addEventListener() {},
  });
  const initial = context.TURBOPACK.push({
    otherChunks: ["initial-body.js"],
    runtimeModuleIds: [],
  });
  await context.TURBOPACK.push(["initial-body.js", "initial-body", () => {}]);
  await initial;
  assert.equal(requestedScripts.length, initialRequestCount);

  // The initial HTML uses a relative URL. The runtime sees an absolute one.
  headLinks.push(existingLink("./initial.css"));
  bodyLinks.push(existingLink("initial-body.css"), existingLink("lazy-body.css"));
  await context.TURBOPACK.push({
    otherChunks: ["initial.css", "initial-body.css"],
    runtimeModuleIds: [],
  });
  assert.deepEqual(requestedStyles, []);

  // Conditional or disabled stylesheets cannot supply the initial styles.
  headLinks.push(
    existingLink("./print.css", "stylesheet", { media: "print" }),
    existingLink("./disabled.css", "stylesheet", { disabled: "" }),
    existingLink("./all.css", "stylesheet", { media: "ALL" }),
  );
  await context.TURBOPACK.push({
    otherChunks: ["print.css", "disabled.css", "all.css"],
    runtimeModuleIds: [],
  });
  assert.deepEqual(requestedStyles.splice(0), [
    mainBase + "print.css",
    mainBase + "disabled.css",
  ]);

  // Lazy CSS can also be requested using the inverse spelling.
  headLinks.push(
    existingLink(mainBase + "lazy.css"),
    existingLink("cached.css?dpl=1&ts=2"),
    existingLink("theme.css?theme=dark"),
    existingLink("variant.css?ts=1&theme=dark"),
    existingLink("./same.css?v=1"),
    existingLink("lazy-print.css", "stylesheet", { media: "print" }),
    { ...existingLink("lazy-disabled.css"), disabled: true },
    existingLink("version.css?v=1"),
    existingLink("preload.css", "preload"),
  );
  await api.loadStyle("lazy.css");
  await api.loadStyle(mainBase + "cached.css");
  await api.loadStyle(mainBase + "same.css?v=1");
  assert.deepEqual(requestedStyles, []);

  // Dynamic loads only reuse stylesheets in the head.
  for (const url of [
    mainBase + "lazy-body.css",
    childBase + "initial.css",
    mainBase + "version.css?v=2",
    mainBase + "theme.css",
    mainBase + "variant.css",
    mainBase + "lazy-print.css",
    mainBase + "lazy-disabled.css",
    mainBase + "preload.css",
  ]) {
    await api.loadStyle(url);
    assert.equal(requestedStyles.at(-1), url);
  }

  context.publicPath = childBase;
  const first = await api.loadFirst();
  assert.equal(first.value, "first");
  assert.equal(requestedScripts.length, initialRequestCount + 1);
  assert.ok(
    requestedScripts[initialRequestCount].startsWith(mainBase),
    `main chunk used the child's public path: ${requestedScripts[initialRequestCount]}`,
  );

  api.setPublicPath(overrideBase);
  assert.equal(api.getPublicPath(), overrideBase);
  assert.equal(context.publicPath, childBase);

  const second = await api.loadSecond();
  assert.equal(second.value, "second");
  assert.equal(requestedScripts.length, initialRequestCount + 2);
  assert.ok(
    requestedScripts[initialRequestCount + 1].startsWith(overrideBase),
    `explicit __webpack_public_path__ was ignored: ${requestedScripts[initialRequestCount + 1]}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
