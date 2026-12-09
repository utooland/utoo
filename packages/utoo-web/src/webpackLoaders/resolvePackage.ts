const DEFAULT_EXPORT_CONDITIONS = ["node", "require", "default"] as const;

export interface ParsedPackageSpecifier {
  readonly packageName: string;
  readonly subpath: string;
}

export function normalizeFilename(filename: string | URL): string {
  if (filename instanceof URL) {
    return filename.protocol === "file:"
      ? decodeURIComponent(filename.pathname)
      : filename.toString();
  }
  if (filename.startsWith("file://")) {
    try {
      const parsed = new URL(filename);
      if (parsed.protocol === "file:") {
        return decodeURIComponent(parsed.pathname);
      }
    } catch {
      return filename;
    }
  }
  return filename;
}

function hasControlOrInvalidChars(value: string): boolean {
  if (value.includes("\\") || value.includes(":")) {
    return true;
  }
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

export function parsePackageSpecifier(
  id: string,
): ParsedPackageSpecifier | null {
  if (
    !id ||
    id.startsWith(".") ||
    id.startsWith("/") ||
    hasControlOrInvalidChars(id)
  ) {
    return null;
  }

  let packageName: string;
  let rest = "";

  if (id.startsWith("@")) {
    const firstSlash = id.indexOf("/");
    if (firstSlash <= 1 || firstSlash === id.length - 1) {
      return null;
    }
    const secondSlash = id.indexOf("/", firstSlash + 1);
    if (secondSlash === -1) {
      packageName = id;
    } else {
      packageName = id.slice(0, secondSlash);
      rest = id.slice(secondSlash + 1);
    }
  } else {
    const firstSlash = id.indexOf("/");
    if (firstSlash === -1) {
      packageName = id;
    } else {
      packageName = id.slice(0, firstSlash);
      rest = id.slice(firstSlash + 1);
    }
  }

  const pkgSegments = packageName.split("/");
  if (
    pkgSegments.some(
      (segment) => !segment || segment === "." || segment === "..",
    )
  ) {
    return null;
  }

  if (!rest) {
    return { packageName, subpath: "." };
  }

  const subSegments = rest.split("/");
  if (subSegments.some((segment) => !segment || segment === "..")) {
    return null;
  }

  return { packageName, subpath: `./${rest}` };
}

function isSafeExportTarget(target: string): boolean {
  if (!target.startsWith("./") || hasControlOrInvalidChars(target)) {
    return false;
  }
  const segments = target.slice(2).split("/");
  return !segments.some((segment) => segment === "..");
}

function resolveExportsTarget(
  target: unknown,
  conditions: ReadonlySet<string>,
  patternMatch?: string,
): string | null | undefined {
  if (target === null) {
    return null;
  }
  if (target === undefined) {
    return undefined;
  }
  if (typeof target === "string") {
    const candidate =
      patternMatch !== undefined
        ? target.replaceAll("*", patternMatch)
        : target;
    return isSafeExportTarget(candidate) ? candidate : null;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveExportsTarget(item, conditions, patternMatch);
      if (resolved === null) {
        return null;
      }
      if (resolved !== undefined) {
        return resolved;
      }
    }
    return undefined;
  }
  if (typeof target === "object") {
    for (const [key, value] of Object.entries(target)) {
      if (key.startsWith(".")) {
        continue;
      }
      if (conditions.has(key)) {
        const resolved = resolveExportsTarget(value, conditions, patternMatch);
        if (resolved !== undefined) {
          return resolved;
        }
      }
    }
    return undefined;
  }
  return undefined;
}

function matchPatternExports(
  exportsMap: Record<string, unknown>,
  subpath: string,
  conditions: ReadonlySet<string>,
): string | null | undefined {
  const candidates: Array<{
    key: string;
    prefixLen: number;
    suffixLen: number;
    starMatch: string;
  }> = [];

  for (const key of Object.keys(exportsMap)) {
    if (!key.startsWith(".")) {
      continue;
    }
    const starIndex = key.indexOf("*");
    if (starIndex === -1 || starIndex !== key.lastIndexOf("*")) {
      continue;
    }
    const prefix = key.slice(0, starIndex);
    const suffix = key.slice(starIndex + 1);
    if (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix)
    ) {
      candidates.push({
        key,
        prefixLen: prefix.length,
        suffixLen: suffix.length,
        starMatch: subpath.slice(prefix.length, subpath.length - suffix.length),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.prefixLen !== a.prefixLen) {
      return b.prefixLen - a.prefixLen;
    }
    return b.suffixLen - a.suffixLen;
  });

  for (const candidate of candidates) {
    const resolved = resolveExportsTarget(
      exportsMap[candidate.key],
      conditions,
      candidate.starMatch,
    );
    if (resolved !== undefined) {
      return resolved;
    }
  }

  return undefined;
}

export function resolvePackageExports(
  exportsField: unknown,
  subpath: string,
  conditions: readonly string[] = DEFAULT_EXPORT_CONDITIONS,
): string | null | undefined {
  if (exportsField === null) {
    return null;
  }
  if (exportsField === undefined) {
    return undefined;
  }

  const conditionSet = new Set(conditions);

  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    if (subpath !== ".") {
      return undefined;
    }
    return resolveExportsTarget(exportsField, conditionSet);
  }

  if (typeof exportsField !== "object") {
    return undefined;
  }

  const exportsRecord = exportsField as Record<string, unknown>;
  const keys = Object.keys(exportsRecord);
  const hasSubpathKeys = keys.some((key) => key.startsWith("."));

  if (hasSubpathKeys) {
    if (Object.prototype.hasOwnProperty.call(exportsRecord, subpath)) {
      return resolveExportsTarget(exportsRecord[subpath], conditionSet);
    }
    return matchPatternExports(exportsRecord, subpath, conditionSet);
  }

  if (subpath !== ".") {
    return undefined;
  }
  return resolveExportsTarget(exportsRecord, conditionSet);
}
