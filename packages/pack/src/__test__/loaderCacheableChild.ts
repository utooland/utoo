import path from "node:path";

const project = process.argv[2];

async function main() {
  const binding = process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  if (binding) {
    // Let domparser-rs load its own addon when importing the build command.
    await import("../binding");
    delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
  }
  const { build } = await import("../commands/build");
  // Worker threads need to load the same native binding as the parent.
  if (binding) process.env.NAPI_RS_NATIVE_LIBRARY_PATH = binding;
  await build(
    {
      buildId: "loader-cacheable",
      tracing: false,
      config: {
        mode: "production",
        entry: [{ import: "./index.js" }],
        output: { path: "dist", clean: true },
        module: {
          rules: {
            "*.volatile": {
              loaders: [path.join(project, "volatile.cjs")],
              as: "*.js",
            },
            "*.stable": {
              loaders: [path.join(project, "stable.cjs")],
              as: "*.js",
            },
          },
        },
        sourceMaps: false,
        persistentCaching: true,
      },
    },
    project,
    project,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
