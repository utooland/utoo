import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const NUMERIC_IDENT_RE = /^\d+$/;

export function parseSemver(version) {
  if (typeof version !== "string") {
    throw new Error(`Invalid SemVer version: expected string, got ${typeof version}`);
  }
  const match = SEMVER_RE.exec(version);
  if (!match) {
    throw new Error(`Invalid SemVer version: "${version}"`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  for (const key of ["major", "minor", "patch"]) {
    if (pa[key] !== pb[key]) {
      return pa[key] > pb[key] ? 1 : -1;
    }
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;

  if (aPre.length === 0 && bPre.length === 0) {
    return 0;
  }
  if (aPre.length === 0) {
    return 1;
  }
  if (bPre.length === 0) {
    return -1;
  }

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) {
      continue;
    }
    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      const an = Number(ai);
      const bn = Number(bi);
      if (an !== bn) {
        return an > bn ? 1 : -1;
      }
      continue;
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1;
    }
    return ai > bi ? 1 : -1;
  }

  if (aPre.length !== bPre.length) {
    return aPre.length > bPre.length ? 1 : -1;
  }
  return 0;
}

export function selectPackSharedVersion(distTags, tag = "latest") {
  const latest = distTags?.latest;
  if (typeof latest !== "string") {
    throw new Error("Missing @utoo/pack-shared dist-tags.latest");
  }
  parseSemver(latest);

  if (tag === "latest") {
    return latest;
  }

  const candidate = distTags[tag];
  if (typeof candidate === "string") {
    parseSemver(candidate);
    if (compareSemver(candidate, latest) > 0) {
      return candidate;
    }
  }

  return latest;
}

function main() {
  const tag = process.argv[2] || "latest";
  const override = process.env.PACK_SHARED_VERSION?.trim();
  if (override) {
    parseSemver(override);
    process.stdout.write(`${override}\n`);
    return;
  }

  const raw = execFileSync(
    "npm",
    [
      "view",
      "@utoo/pack-shared",
      "dist-tags",
      "--registry=https://registry.npmjs.org",
      "--json",
    ],
    { encoding: "utf8" },
  );
  const distTags = JSON.parse(raw);
  const version = selectPackSharedVersion(distTags, tag);
  process.stdout.write(`${version}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
