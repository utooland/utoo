import fs from "fs";
import path from "path";
import type { NapiWrittenEndpoint } from "../binding";

export interface Assets {
  js: string[];
  css: string[];
}

function isJavascriptAsset(file: string): boolean {
  return (
    file.endsWith(".js") &&
    !file.endsWith(".LICENSE.txt") &&
    !file.endsWith(".map")
  );
}

// Keep each entry's CSS cascade, including A → B → A when two CSS modules
// have identical content hashes. Deduplicate shared files across entries.
function collectInitialAssets() {
  const js = new Set<string>();
  const css: string[] = [];
  const previousCss = new Set<string>();

  function addEntry(files: string[], isScript = isJavascriptAsset) {
    const start = css.length;
    for (const file of files) {
      if (isScript(file)) js.add(file);
      if (
        file.endsWith(".css") &&
        !previousCss.has(file) &&
        css[css.length - 1] !== file
      ) {
        css.push(file);
      }
    }
    for (let i = start; i < css.length; i++) previousCss.add(css[i]);
  }

  return { addEntry, assets: () => ({ js: [...js], css }) };
}

export function getInitialAssetsFromStats(outputDir: string): Assets {
  const { addEntry, assets } = collectInitialAssets();
  const statsPath = path.join(outputDir, "stats.json");
  if (fs.existsSync(statsPath)) {
    try {
      const stats = JSON.parse(fs.readFileSync(statsPath, "utf-8"));
      if (stats.entrypoints) {
        for (const entrypoint of Object.values<{ assets?: { name: string }[] }>(
          stats.entrypoints,
        )) {
          addEntry(
            entrypoint.assets?.map((asset) => asset.name) ?? [],
            (file) => file.endsWith(".js"),
          );
        }
      }
    } catch (e) {
      console.warn("Failed to read stats.json for assets discovery", e);
    }
  }
  return assets();
}

export function getInitialAssetsFromEndpointPaths(
  endpoints: NapiWrittenEndpoint[],
): Assets {
  const { addEntry, assets } = collectInitialAssets();
  for (const endpoint of endpoints) addEntry(endpoint.clientPaths);
  return assets();
}
