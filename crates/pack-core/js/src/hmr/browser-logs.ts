export type BrowserToTerminal = boolean | "error" | "warn";
type BrowserLogMethod =
  | "assert"
  | "debug"
  | "dir"
  | "dirxml"
  | "error"
  | "group"
  | "groupCollapsed"
  | "groupEnd"
  | "info"
  | "log"
  | "table"
  | "trace"
  | "warn";

export interface BrowserLogEntry {
  method: BrowserLogMethod;
  kind: "console" | "uncaught-error" | "unhandled-rejection";
  args: string[];
  stack?: string;
}

export interface BrowserLogsMessage {
  event: "browser-logs";
  entries: BrowserLogEntry[];
}

interface BrowserLogForwardingOptions {
  browserToTerminal?: BrowserToTerminal;
  addMessageListener(
    callback: (event: {
      type: string;
      browserToTerminal?: BrowserToTerminal;
    }) => void,
  ): void;
  sendMessage(data: BrowserLogsMessage): boolean;
}

const CONSOLE_METHODS: BrowserLogMethod[] = [
  "assert",
  "log",
  "info",
  "warn",
  "error",
  "debug",
  "table",
  "trace",
  "dir",
  "dirxml",
  "group",
  "groupCollapsed",
  "groupEnd",
];
const MAX_DEPTH = 5;
const MAX_ITEMS = 100;
const MAX_STRING_LENGTH = 10_000;
const MAX_QUEUED_ENTRIES = 1_000;
export const MAX_STACK_JSON_BYTES = 64_000;
export const MAX_ENTRY_JSON_BYTES = 256_000;
export const MAX_BATCH_JSON_BYTES = 512_000;

const BATCH_WRAPPER_JSON_BYTES = utf8ByteLength(
  JSON.stringify({ event: "browser-logs", entries: [] }),
);

let initialized = false;

export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < str.length &&
      str.charCodeAt(i + 1) >= 0xdc00 &&
      str.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function sliceAtCodePointBoundary(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const prev = value.charCodeAt(end - 1);
  const next = value.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function truncateStringToJsonUtf8Bytes(
  value: string,
  maxJsonBytes: number,
): string {
  if (utf8ByteLength(JSON.stringify(value)) <= maxJsonBytes) {
    return value;
  }
  if (maxJsonBytes < 5) {
    return "";
  }
  let lo = 0;
  let hi = value.length;
  let best = "…";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = `${sliceAtCodePointBoundary(value, mid)}…`;
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxJsonBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function boundBrowserLogEntry(
  entry: BrowserLogEntry,
  maxEntryJsonBytes = MAX_ENTRY_JSON_BYTES,
): BrowserLogEntry {
  const args = entry.args.slice(0, MAX_ITEMS).map((arg) => truncate(arg));
  const stack =
    entry.stack !== undefined
      ? truncateStringToJsonUtf8Bytes(
          entry.stack,
          Math.min(MAX_STACK_JSON_BYTES, Math.floor(maxEntryJsonBytes / 4)),
        )
      : undefined;

  const bounded: BrowserLogEntry =
    stack !== undefined
      ? { method: entry.method, kind: entry.kind, args, stack }
      : { method: entry.method, kind: entry.kind, args };

  if (utf8ByteLength(JSON.stringify(bounded)) <= maxEntryJsonBytes) {
    return bounded;
  }

  const emptyArgsOverhead = utf8ByteLength(
    JSON.stringify(
      stack !== undefined
        ? { method: entry.method, kind: entry.kind, args: [], stack }
        : { method: entry.method, kind: entry.kind, args: [] },
    ),
  );
  let remainingArgsBudget = Math.max(0, maxEntryJsonBytes - emptyArgsOverhead);
  const cappedArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const commaBytes = i > 0 ? 1 : 0;
    const reserveForRest = (args.length - 1 - i) * 6;
    const argBudget = Math.max(
      5,
      remainingArgsBudget - commaBytes - reserveForRest,
    );
    const nextArg = truncateStringToJsonUtf8Bytes(args[i], argBudget);
    const used = commaBytes + utf8ByteLength(JSON.stringify(nextArg));
    remainingArgsBudget = Math.max(0, remainingArgsBudget - used);
    cappedArgs.push(nextArg);
  }

  return stack !== undefined
    ? { method: entry.method, kind: entry.kind, args: cappedArgs, stack }
    : { method: entry.method, kind: entry.kind, args: cappedArgs };
}

export function splitBrowserLogBatches(
  entries: readonly BrowserLogEntry[],
  maxBatchJsonBytes = MAX_BATCH_JSON_BYTES,
  maxBatchItems = MAX_QUEUED_ENTRIES,
): BrowserLogEntry[][] {
  if (entries.length === 0) {
    return [];
  }
  const effectiveEntryLimit = Math.min(
    MAX_ENTRY_JSON_BYTES,
    Math.max(1_024, maxBatchJsonBytes - BATCH_WRAPPER_JSON_BYTES),
  );
  const batches: BrowserLogEntry[][] = [];
  let currentBatch: BrowserLogEntry[] = [];
  let currentBatchBytes = BATCH_WRAPPER_JSON_BYTES;

  for (const rawEntry of entries) {
    const entry = boundBrowserLogEntry(rawEntry, effectiveEntryLimit);
    const entryBytes = utf8ByteLength(JSON.stringify(entry));
    const delimiterBytes = currentBatch.length > 0 ? 1 : 0;

    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= maxBatchItems ||
        currentBatchBytes + delimiterBytes + entryBytes > maxBatchJsonBytes)
    ) {
      batches.push(currentBatch);
      currentBatch = [entry];
      currentBatchBytes = BATCH_WRAPPER_JSON_BYTES + entryBytes;
    } else {
      currentBatch.push(entry);
      currentBatchBytes += delimiterBytes + entryBytes;
    }
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
}

export function initializeBrowserLogForwarding(
  options: BrowserLogForwardingOptions,
): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  let level: BrowserToTerminal = options.browserToTerminal ?? false;
  let connected = false;
  let stopForwarding: (() => void) | undefined;
  let flushScheduled = false;
  const entries: BrowserLogEntry[] = [];

  const flush = () => {
    flushScheduled = false;
    if (!connected || level === false || entries.length === 0) return;
    const snapshot = entries.splice(0, entries.length);
    const forwarded = snapshot.filter((entry) =>
      shouldForward(level, entry.method),
    );
    if (forwarded.length === 0) return;

    const batches = splitBrowserLogBatches(forwarded);
    for (let i = 0; i < batches.length; i++) {
      if (
        !options.sendMessage({ event: "browser-logs", entries: batches[i] })
      ) {
        const unsent = batches.slice(i).flat();
        const merged = [...unsent, ...entries];
        entries.length = 0;
        entries.push(...merged.slice(-MAX_QUEUED_ENTRIES));
        break;
      }
    }
  };

  const scheduleFlush = () => {
    if (flushScheduled || !connected || level === false) return;
    flushScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(flush);
    } else {
      setTimeout(flush, 0);
    }
  };

  const enqueue = (entry: BrowserLogEntry) => {
    if (!shouldForward(level, entry.method)) return;
    if (entries.length === MAX_QUEUED_ENTRIES) entries.shift();
    entries.push(boundBrowserLogEntry(entry));
    scheduleFlush();
  };

  const startForwarding = () => {
    const browserConsole = console as unknown as Record<
      BrowserLogMethod,
      (...args: unknown[]) => void
    >;
    const restoreConsole: Array<() => void> = [];
    for (const method of CONSOLE_METHODS) {
      const original = browserConsole[method];
      const wrapped = (...args: unknown[]) => {
        original.apply(browserConsole, args);
        if (method === "assert" && args[0]) return;
        if (isInternalHmrLog(args)) return;
        const forwardedArgs = method === "assert" ? args.slice(1) : args;
        enqueue({
          method,
          kind: "console",
          args: forwardedArgs
            .slice(0, MAX_ITEMS)
            .map((arg) => serializeValue(arg)),
          stack: captureStack(2),
        });
      };
      browserConsole[method] = wrapped;
      restoreConsole.push(() => {
        if (browserConsole[method] === wrapped) {
          browserConsole[method] = original;
        }
      });
    }

    const onError = (event: ErrorEvent) => {
      const error = event.error instanceof Error ? event.error : undefined;
      enqueue({
        method: "error",
        kind: "uncaught-error",
        args: [
          truncate(
            error
              ? `Uncaught ${error.name}: ${error.message}`
              : `Uncaught Error: ${event.message}`,
          ),
        ],
        stack: error?.stack,
      });
    };

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      enqueue({
        method: "error",
        kind: "unhandled-rejection",
        args: [
          truncate(
            reason instanceof Error
              ? `Unhandled Promise rejection: ${reason.name}: ${reason.message}`
              : `Unhandled Promise rejection: ${serializeValue(reason)}`,
          ),
        ],
        stack: reason instanceof Error ? reason.stack : undefined,
      });
    };

    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    return () => {
      for (const restore of restoreConsole) restore();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  };

  // The bootstrap supplies the configuration before the application starts.
  // Capture enabled startup diagnostics while waiting for the HMR connection.
  if (level !== false) stopForwarding = startForwarding();

  options.addMessageListener((event) => {
    if (
      event.type !== "turbopack-connected" ||
      event.browserToTerminal === undefined
    ) {
      return;
    }
    connected = true;
    level = event.browserToTerminal;
    if (level === false) {
      stopForwarding?.();
      stopForwarding = undefined;
      entries.length = 0;
    } else {
      stopForwarding ??= startForwarding();
      scheduleFlush();
    }
  });
}

export function shouldForward(
  level: BrowserToTerminal,
  method: BrowserLogMethod,
): boolean {
  if (level === false) return false;
  if (level === true) return true;
  if (level === "warn")
    return method === "warn" || method === "error" || method === "assert";
  return method === "error" || method === "assert";
}

export function serializeValue(value: unknown): string {
  return serialize(value, 0, new WeakSet<object>());
}

function serialize(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
): string {
  if (typeof value === "string") return truncate(value);
  if (value === undefined) return "undefined";
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol") return String(value);
  if (typeof value === "function")
    return `[Function ${value.name || "anonymous"}]`;
  if (value instanceof Error)
    return truncate(`${value.name}: ${value.message}`);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof RegExp) return String(value);
  if (typeof value !== "object") return String(value);
  if (ancestors.has(value)) return "[Circular]";
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? "[Array]" : "[Object]";

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_ITEMS)
        .map((item) => serialize(item, depth + 1, ancestors));
      if (value.length > MAX_ITEMS)
        items.push(`… ${value.length - MAX_ITEMS} more`);
      return `[${items.join(", ")}]`;
    }

    const keys = Object.keys(value).slice(0, MAX_ITEMS);
    const items = keys.map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const serialized =
        descriptor && "value" in descriptor
          ? serialize(descriptor.value, depth + 1, ancestors)
          : "[Getter]";
      return `${key}: ${serialized}`;
    });
    const remaining = Object.keys(value).length - keys.length;
    if (remaining > 0) items.push(`… ${remaining} more`);
    return `{ ${items.join(", ")} }`;
  } catch {
    return "[Unserializable]";
  } finally {
    ancestors.delete(value);
  }
}

function truncate(value: string): string {
  return value.length > MAX_STRING_LENGTH
    ? `${sliceAtCodePointBoundary(value, MAX_STRING_LENGTH)}…`
    : value;
}

function captureStack(framesToSkip: number): string | undefined {
  const stack = new Error().stack;
  if (!stack) return undefined;
  return stack
    .split("\n")
    .slice(framesToSkip + 1)
    .join("\n");
}

function isInternalHmrLog(args: unknown[]): boolean {
  return typeof args[0] === "string" && args[0].startsWith("[HMR]");
}
