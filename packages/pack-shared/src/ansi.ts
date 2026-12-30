/**
 * Browser-safe ANSI styling and code-frame formatting helpers.
 * Never touches undeclared Node globals so `@utoo/pack-shared` can be safely
 * imported and executed in browser main-thread and worker runtimes.
 */

export function isAnsiColorSupported(): boolean {
  if (typeof process !== "object" || process === null) {
    return false;
  }
  const env =
    typeof process.env === "object" && process.env !== null
      ? process.env
      : undefined;
  const argv = Array.isArray(process.argv) ? process.argv : [];
  if ((env && "NO_COLOR" in env) || argv.includes("--no-color")) {
    return false;
  }
  if (env && "FORCE_COLOR" in env) {
    return env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  }
  if (argv.includes("--color")) {
    return true;
  }
  return Boolean(
    typeof process.stdout === "object" &&
      process.stdout !== null &&
      process.stdout.isTTY,
  );
}

function wrapAnsi(
  open: string,
  close: string,
  replaceClose: string,
): (input: string) => string {
  return (input: string) => {
    if (!input) return input;
    const index = input.indexOf(close, open.length);
    const body = index === -1 ? input : input.replaceAll(close, replaceClose);
    return `${open}${body}${close}`;
  };
}

const ansiBold = wrapAnsi("\x1b[1m", "\x1b[22m", "\x1b[22m\x1b[1m");
const ansiRed = wrapAnsi("\x1b[31m", "\x1b[39m", "\x1b[31m");
const ansiGreen = wrapAnsi("\x1b[32m", "\x1b[39m", "\x1b[32m");
const ansiMagenta = wrapAnsi("\x1b[35m", "\x1b[39m", "\x1b[35m");
const ansiGray = wrapAnsi("\x1b[90m", "\x1b[39m", "\x1b[90m");
const ansiReset = (s: string) => `\x1b[0m${s}\x1b[0m`;

export interface AnsiPalette {
  bold: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  magenta: (s: string) => string;
  gray: (s: string) => string;
  reset: (s: string) => string;
}

const identity = (s: string) => s;

const COLOR_PALETTE: AnsiPalette = {
  bold: ansiBold,
  red: ansiRed,
  green: ansiGreen,
  magenta: ansiMagenta,
  gray: ansiGray,
  reset: ansiReset,
};

const PLAIN_PALETTE: AnsiPalette = {
  bold: identity,
  red: identity,
  green: identity,
  magenta: identity,
  gray: identity,
  reset: identity,
};

export function getAnsiPalette(enabled?: boolean): AnsiPalette {
  const useColor = enabled ?? isAnsiColorSupported();
  return useColor ? COLOR_PALETTE : PLAIN_PALETTE;
}

export interface CodeFramePosition {
  line: number;
  column?: number;
}

export interface CodeFrameLocation {
  start: CodeFramePosition;
  end?: CodeFramePosition;
}

const NEWLINE_REGEX = /\r\n|[\n\r\u2028\u2029]/;

export function formatCodeFrame(
  rawLines: string,
  loc: CodeFrameLocation,
  options: {
    forceColor?: boolean;
    linesAbove?: number;
    linesBelow?: number;
  } = {},
): string {
  const shouldColor = options.forceColor === true;
  const palette = getAnsiPalette(shouldColor);
  const linesAbove = options.linesAbove ?? 2;
  const linesBelow = options.linesBelow ?? 3;

  const lines = rawLines.split(NEWLINE_REGEX);
  const startLine = Math.max(loc.start.line, 1);
  const startColumn = loc.start.column ?? 0;
  const endLine = Math.max(loc.end?.line ?? startLine, startLine);
  const endColumn = loc.end?.column ?? startColumn;

  const start = Math.max(startLine - (linesAbove + 1), 0);
  const end = Math.min(lines.length, endLine + linesBelow);
  const numberMaxWidth = String(Math.max(end, 1)).length;

  const markerLines = new Map<number, true | [number, number]>();
  const lineDiff = endLine - startLine;
  if (lineDiff > 0) {
    for (let i = 0; i <= lineDiff; i++) {
      const lineNum = startLine + i;
      const lineText = lines[lineNum - 1] ?? "";
      if (!startColumn) {
        markerLines.set(lineNum, true);
      } else if (i === 0) {
        markerLines.set(lineNum, [
          startColumn,
          Math.max(lineText.length - startColumn + 1, 1),
        ]);
      } else if (i === lineDiff) {
        markerLines.set(lineNum, [1, Math.max(endColumn - 1, 1)]);
      } else {
        markerLines.set(lineNum, [1, Math.max(lineText.length, 1)]);
      }
    }
  } else if (startColumn === endColumn) {
    markerLines.set(startLine, startColumn ? [startColumn, 1] : true);
  } else {
    markerLines.set(startLine, [
      startColumn,
      Math.max(endColumn - startColumn, 1),
    ]);
  }

  const colorGutter = palette.gray;
  const colorMarker = (s: string) => palette.bold(palette.red(s));

  const rendered = lines.slice(start, end).map((line, index) => {
    const lineNumber = start + 1 + index;
    const paddedNumber = String(lineNumber).padStart(numberMaxWidth, " ");
    const gutter = ` ${paddedNumber} |`;
    const marker = markerLines.get(lineNumber);
    const body = line.length > 0 ? ` ${line}` : "";

    if (!marker) {
      return ` ${colorGutter(gutter)}${body}`;
    }

    let markerLine = "";
    if (Array.isArray(marker)) {
      const markerSpacing = line
        .slice(0, Math.max(marker[0] - 1, 0))
        .replace(/[^\t]/g, " ");
      const count = Math.max(marker[1] || 1, 1);
      markerLine = [
        "\n ",
        colorGutter(gutter.replace(/\d/g, " ")),
        " ",
        markerSpacing,
        colorMarker("^").repeat(count),
      ].join("");
    }

    return `${colorMarker(">")}${colorGutter(gutter)}${body}${markerLine}`;
  });

  const frame = rendered.join("\n");
  return shouldColor ? palette.reset(frame) : frame;
}
