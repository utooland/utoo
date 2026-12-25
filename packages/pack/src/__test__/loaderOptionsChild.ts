import path from "node:path";
import { build } from "../commands/build";

const project = process.argv[2];

build(
  {
    tracing: false,
    config: {
      mode: "production",
      entry: [{ import: "./index.js" }],
      output: { path: "dist" },
      module: {
        rules: {
          "index.js": [
            {
              loaders: [
                {
                  loader: path.join(project, "produce.cjs"),
                  options: { label: "" },
                },
              ],
            },
            { loaders: [path.join(project, "consume.cjs")] },
          ],
        },
      },
      sourceMaps: true,
      persistentCaching: false,
    },
  },
  project,
  project,
).catch((error) => {
  console.error(error);
  process.exit(1);
});
