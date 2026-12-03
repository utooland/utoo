import fs from "fs";
import path from "path";
import WebSocket from "ws";
import { type DevServerReadyContext, serve } from "../index";

const [, , projectPath, portArg] = process.argv;

if (!projectPath || !portArg) {
  throw new Error("Usage: serveClientPathsChild <projectPath> <port>");
}

const port = Number(portArg);
const srcDir = path.join(projectPath, "src");
const statsPath = path.join(projectPath, "dist", "stats.json");

function normalizeFileName(name: string): string {
  return name.replace(/_(?:[0-9a-f]{8}|[0-9a-z_-]{13})(?=\.)/g, "_<hash>");
}

async function checkStaleSubscription(origin: string, files: string[]) {
  const chunkList = files.find(
    (name) =>
      name.endsWith(".js") &&
      fs
        .readFileSync(path.join(projectPath, "dist", name), "utf8")
        .startsWith('(globalThis["TURBOPACK_CHUNK_LISTS"]'),
  );
  if (!chunkList) throw new Error("Missing emitted browser chunk list");
  const ws = new WebSocket(
    new URL("/turbopack-hmr", origin.replace("http:", "ws:")),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("No HMR restart for stale chunk list")),
        8000,
      );
      ws.once("close", () => {
        clearTimeout(timeout);
        reject(new Error("HMR closed before restart"));
      });
      ws.once("error", reject);
      ws.once("open", () =>
        ws.send(
          JSON.stringify({
            type: "turbopack-subscribe",
            path: chunkList,
            version: "stale",
          }),
        ),
      );
      ws.on("message", (bytes) => {
        const message = JSON.parse(bytes.toString());
        if (
          message.action === "turbopack-message" &&
          message.data.some(
            (update: { type: string }) => update.type === "restart",
          )
        ) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
  } finally {
    ws.terminate();
  }
}

async function main() {
  fs.rmSync(projectPath, { recursive: true, force: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(
    path.join(srcDir, "index.js"),
    'console.log("serve client paths snapshot");\n',
  );

  let readyContext: DevServerReadyContext | undefined;

  const handle = await serve(
    {
      config: {
        entry: [{ import: "./src/index.js", name: "main" }],
        output: { path: "./dist", clean: true },
        stats: false,
      },
    },
    projectPath,
    projectPath,
    {
      hostname: "127.0.0.1",
      logServerInfo: false,
      returnHandle: true,
      handleSignals: false,
      port,
      onReady(context) {
        readyContext = context;
      },
    },
  );

  if (!readyContext) {
    throw new Error("serve onReady callback was not called");
  }

  const origin = `http://127.0.0.1:${port}`;
  await checkStaleSubscription(origin, readyContext.clientPaths);
  const [existingGet, missingGet, missingHead, unsupportedMethod] =
    await Promise.all([
      fetch(`${origin}/main.js`),
      fetch(`${origin}/favicon.ico`),
      fetch(`${origin}/favicon.ico`, { method: "HEAD" }),
      fetch(`${origin}/favicon.ico`, { method: "POST" }),
    ]);

  console.log(
    `__CLIENT_PATHS_SNAPSHOT__${JSON.stringify({
      clientPaths: readyContext.clientPaths.map(normalizeFileName).sort(),
      existingGetStatus: existingGet.status,
      missingGetStatus: missingGet.status,
      missingHeadStatus: missingHead.status,
      statsGenerated: fs.existsSync(statsPath),
      unsupportedMethodAllow: unsupportedMethod.headers.get("allow"),
      unsupportedMethodStatus: unsupportedMethod.status,
    })}`,
  );
  await handle.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
