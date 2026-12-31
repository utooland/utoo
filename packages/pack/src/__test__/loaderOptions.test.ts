import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));

it("validates options, passes source maps and emits loader assets outside the Pack installation", async () => {
  const project = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pack-loader-")),
  );
  try {
    fs.writeFileSync(path.join(project, "index.js"), 'export default "ok";');
    fs.writeFileSync(
      path.join(project, "produce.cjs"),
      `module.exports = function(source, map) {
        const assert = require("node:assert/strict");
        assert.equal(map, undefined);
        const { getOptions } = this;
        const schema = { type: "object", properties: { label: { type: "string" } } };
        assert.equal(getOptions(schema).label, "");
        assert.throws(() => getOptions({ type: "object", additionalProperties: false }), /label/);
        this.emitFile("assets/nested.bin", Buffer.from([0, 255, 128, 10]));
        this.callback(null, source, {
          version: 3, sources: ["original.ts"], sourcesContent: [source],
          names: [], mappings: "AAAA"
        });
      };`,
    );
    fs.writeFileSync(
      path.join(project, "consume.cjs"),
      `module.exports = function(source, map) {
        const assert = require("node:assert/strict");
        assert.equal(map.sourcesContent[0], source);
        assert.ok(map.sources[0].endsWith("original.ts"));
        require("node:fs").writeFileSync(__dirname + "/consumed", "ok");
        return source;
      };`,
    );
    await execute(
      process.execPath,
      [
        path.resolve(
          testDir,
          "../../../../node_modules/vite-node/vite-node.mjs",
        ),
        path.join(testDir, "loaderOptionsChild.ts"),
        project,
      ],
      { timeout: 45_000, env: { ...process.env, UTOO_ROOT_PATH: "" } },
    );
    expect(
      fs.readFileSync(path.join(project, "dist/assets/nested.bin")),
    ).toEqual(Buffer.from([0, 255, 128, 10]));
    if (!fs.existsSync(path.join(project, "consumed"))) {
      throw new Error("The second loader did not receive the input map");
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}, 60_000);
