import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [, , project, mode] = process.argv;
const checkImport = mode !== "fragmented";
const output = path.join(project, "dist");

async function main() {
  // Avoid applying the pack binding override to domparser-rs.
  if (process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
    await import("../binding");
    delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  }
  const { build } = await import("../commands/build");
  const { compatOptionsFromWebpack } = await import("../config/webpackCompat");
  assert(
    mode === "common" ||
      mode === "identical" ||
      mode === "below-threshold" ||
      mode === "fragmented" ||
      mode === "graph" ||
      mode === "loose" ||
      mode === "strict" ||
      mode === "strict-object",
  );

  // Base and reset always travel together. The widget must not cross a
  // page-local rule, and the same two global styles load in opposing orders.
  const parts = [..."abcdefgh"].map((letter) => `part${letter}`);
  const pages: Record<string, string[]> =
    mode === "identical"
      ? {
          a: ["red", "blue", "again"],
          b: ["red"],
          c: ["blue"],
          d: ["again"],
        }
      : mode === "fragmented"
        ? {
            a: [
              "base",
              "reset",
              ...parts.flatMap((part) => [`local${part}`, part]),
            ],
            b: ["base", "reset", ...[...parts].reverse()],
            c: ["base", "reset"],
          }
        : {
            a: ["base", "reset", "local", "theme", "widget", "red", "blue"],
            b: ["base", "reset", "widget", "blue", "red"],
            c: ["base", "reset", "widget"],
          };
  if (mode === "common") {
    // All parts also load lazily from c. The other pages use them together at
    // startup, so the lazy group can reuse one file without loading extra CSS.
    pages.a.push(...parts);
    pages.b.push(...parts);
    fs.writeFileSync(
      path.join(project, "lazy.js"),
      parts.map((name) => `import "./${name}.css";`).join("\n"),
    );
  }
  for (const name of new Set(Object.values(pages).flat())) {
    const prefix =
      name === "theme" ? '@import "https://example.com/theme.css";\n' : "";
    fs.writeFileSync(
      path.join(project, `${name}.css`),
      mode === "identical"
        ? `.probe { color: ${name === "blue" ? "blue" : "red"}; }\n`
        : `${prefix}.${name} { color: ${name === "red" ? "red" : "blue"}; }\n`,
    );
  }
  const entry = Object.entries(pages).map(([name, styles]) => {
    fs.writeFileSync(
      path.join(project, `${name}.js`),
      styles.map((style) => `import "./${style}.css";`).join("\n"),
    );
    return { name, import: `./${name}.js`, html: { filename: `${name}.html` } };
  });
  if (mode === "common") {
    fs.appendFileSync(path.join(project, "c.js"), '\nimport("./lazy.js");');
  }
  const optimization =
    mode === "common" ||
    mode === "identical" ||
    mode === "below-threshold" ||
    mode === "fragmented"
      ? compatOptionsFromWebpack({
          webpackMode: true,
          mode: "production",
          optimization: {
            splitChunks: {
              chunks: "initial",
              cacheGroups: {
                common: {
                  name: "common",
                  minChunks: mode === "below-threshold" ? 4 : 2,
                },
              },
            },
          },
        }).config.optimization
      : {
          cssChunking:
            mode === "strict-object" ? { type: "strict" as const } : mode,
        };
  await build(
    {
      buildId: "style-order",
      tracing: false,
      config: {
        mode: "production",
        entry,
        output: { path: output, clean: true, publicPath: "/" },
        sourceMaps: false,
        persistentCaching: false,
        optimization: {
          ...optimization,
          minify: mode === "identical",
        },
      },
    },
    project,
    project,
  );

  const read = (file: string) =>
    fs.readFileSync(path.join(output, file), "utf8");
  const sharedFiles = new Map<string, string>();
  for (const [page, expected] of Object.entries(pages)) {
    const html = read(`${page}.html`);
    const files = Array.from(
      html.matchAll(/<link\b[^>]*\bhref="\/([^"]+\.css)"/g),
      (match) => match[1],
    );
    if (mode === "identical") {
      // The first and last modules minify to the same URL. Both occurrences
      // must survive in the HTML because a different rule separates them.
      const colors = files.flatMap((file) =>
        Array.from(read(file).matchAll(/color:\s*([^;}]+)/g), ([, color]) =>
          color === "#00f" ? "blue" : color,
        ),
      );
      assert.deepEqual(
        colors,
        expected.map((name) => (name === "again" ? "red" : name)),
      );
      continue;
    }
    if (mode === "fragmented" && page === "a") {
      // Four shared runs and the local gaps between them, even though
      // the page imports eight shared styles in a conflicting order.
      assert.ok(files.length <= 9);
    }
    const actual = files.flatMap((file) => {
      const css = read(file);
      const styles = Array.from(
        css.matchAll(/\.([a-z]+)\s*\{/g),
        (match) => match[1],
      );
      for (const style of styles) {
        if (mode === "fragmented" && style.startsWith("part")) continue;
        if (!sharedFiles.has(style)) sharedFiles.set(style, file);
        assert.equal(
          sharedFiles.get(style),
          file,
          `duplicate CSS for ${style}`,
        );
      }
      return styles;
    });
    assert.deepEqual(actual, expected, `CSS order for ${page}`);
  }
  if (mode === "identical") return;
  assert.equal(
    sharedFiles.get("base"),
    sharedFiles.get("reset"),
    "safe prefix should remain grouped",
  );
  if (mode === "common") {
    const partFiles = fs
      .readdirSync(output)
      .filter(
        (file) => file.endsWith(".css") && /\.part[a-h]\s*\{/.test(read(file)),
      );
    assert.deepEqual(
      partFiles,
      [sharedFiles.get("parta")],
      "mixed startup/lazy styles should stay together",
    );
  }
  if (checkImport) {
    const theme = sharedFiles.get("theme");
    assert.ok(theme);
    assert.notEqual(
      theme,
      sharedFiles.get("local"),
      "external @import would be hoisted over local CSS",
    );
    assert.match(read(theme), /@import[^;]*theme\.css/);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
