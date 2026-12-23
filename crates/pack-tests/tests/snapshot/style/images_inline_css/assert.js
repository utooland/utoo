const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const output = path.join(__dirname, "output");
const css = fs.readFileSync(path.join(output, "styles.css"), "utf8");
const imageUrl = css.match(/url\(["']?(static\/picker-camera\.[\da-f]+\.png)["']?\)/)?.[1];

assert.ok(imageUrl, "CSS must reference the emitted image by its hashed path");
assert.ok(fs.existsSync(path.join(output, imageUrl)), "the CSS image must be emitted");

const source = fs.readFileSync(path.join(__dirname, "input/assets/picker-camera.png"));
const dataUri = `data:image/png;base64,${source.toString("base64")}`;
const scripts = fs.readdirSync(output).filter((filename) => filename.endsWith(".js"));
assert.ok(
  scripts.some((filename) => fs.readFileSync(path.join(output, filename), "utf8").includes(dataUri)),
  "JS imports must still inline the image",
);
