import { codeFrameColumns } from "@babel/code-frame";
import {
  renderStyledStringToErrorAnsi,
  type StyledString,
} from "./styledString";

export interface PlainTraceItem {
  fsName: string;
  rootPath: string;
  path: string;
  layer?: string | null;
}

export type PlainTrace = PlainTraceItem[];

export interface Issue {
  severity: string;
  stage: string;
  filePath: string;
  title: StyledString;
  description?: StyledString | null;
  detail?: StyledString | null;
  source?: IssueSource | null;
  documentationLink: string;
  importTraces?: PlainTrace[];
}
export interface IssueSource {
  source: Source;
  range?: IssueSourceRange;
}
export interface IssueSourceRange {
  start: SourcePos;
  end: SourcePos;
}

export interface Source {
  ident: string;
  content?: string;
}
export interface SourcePos {
  line: number;
  column: number;
}

export function formatIssue(issue: Issue, forceColor = true) {
  const { filePath, title, description, source } = issue;
  let { documentationLink } = issue;
  let formattedTitle = renderStyledStringToErrorAnsi(
    title,
    forceColor ? undefined : false,
  ).replace(/\n/g, "\n    ");

  let formattedFilePath = filePath
    .replace("[project]/", "./")
    .replaceAll("/./", "/")
    .replace("\\\\?\\", "");

  let message = "";

  if (source && source.range) {
    const { start } = source.range;
    message = `${formattedFilePath}:${start.line + 1}:${
      start.column + 1
    }\n${formattedTitle}`;
  } else if (formattedFilePath) {
    message = `${formattedFilePath}\n${formattedTitle}`;
  } else {
    message = formattedTitle;
  }
  message += "\n";

  if (source?.range && source.source.content) {
    const { start, end } = source.range;

    message +=
      codeFrameColumns(
        source.source.content,
        {
          start: {
            line: start.line + 1,
            column: start.column + 1,
          },
          end: {
            line: end.line + 1,
            column: end.column + 1,
          },
        },
        // forceColor display is noise on browser
        { forceColor },
      ).trim() + "\n\n";
  }

  if (description) {
    message +=
      renderStyledStringToErrorAnsi(
        description,
        forceColor ? undefined : false,
      ) + "\n\n";
  }

  // TODO: make it possible to enable this for debugging, but not in tests.
  // if (detail) {
  //   message += renderStyledStringToErrorAnsi(detail) + '\n\n'
  // }

  message += formatImportTraces(issue.importTraces);

  if (documentationLink) {
    message += documentationLink + "\n\n";
  }

  return message;
}

function isValidTraceItem(item: unknown): item is PlainTraceItem {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof (item as PlainTraceItem).path === "string"
  );
}

function leafLayerName(items: readonly PlainTraceItem[]): string | undefined {
  for (const item of items) {
    if (item.layer != null && item.layer !== "") {
      return item.layer;
    }
  }
  return undefined;
}

function identicalLayers(items: readonly PlainTraceItem[]): boolean {
  const firstPresentLayer = items.findIndex(
    (item) => item.layer != null && item.layer !== "",
  );
  if (firstPresentLayer === -1) {
    return true;
  }
  if (firstPresentLayer > 0) {
    return false;
  }
  const layer = items[0].layer;
  for (let i = 1; i < items.length; i++) {
    const itemLayer = items[i].layer;
    if (itemLayer == null || itemLayer === "" || itemLayer !== layer) {
      return false;
    }
  }
  return true;
}

function formatIssueTrace(
  items: readonly PlainTraceItem[],
  indent: string,
  printLayers: boolean,
): string {
  return `${items
    .map((item) => {
      let line = indent;
      if (item.fsName && item.fsName !== "project") {
        line += `[${item.fsName}]/`;
      } else {
        line += "./";
      }
      line += item.path;
      if (printLayers && item.layer) {
        line += ` [${item.layer}]`;
      }
      return line;
    })
    .join("\n")}\n\n`;
}

export function formatImportTraces(
  importTraces?: readonly PlainTrace[],
): string {
  if (!Array.isArray(importTraces) || importTraces.length === 0) {
    return "";
  }

  const validTraces: PlainTraceItem[][] = [];
  for (const trace of importTraces) {
    if (!Array.isArray(trace)) {
      continue;
    }
    const items = trace.filter(isValidTraceItem);
    if (items.length > 0) {
      validTraces.push(items);
    }
  }

  if (validTraces.length === 0) {
    return "";
  }

  let message = `Import trace${validTraces.length > 1 ? "s" : ""}:\n`;
  const everyTraceHasADistinctRootLayer =
    new Set(validTraces.map(leafLayerName).filter((layer) => layer != null))
      .size === validTraces.length;

  for (let i = 0; i < validTraces.length; i++) {
    const trace = validTraces[i];
    const layer = leafLayerName(trace);
    let traceIndent = "    ";
    if (everyTraceHasADistinctRootLayer) {
      message += `  ${layer}:\n`;
    } else if (validTraces.length > 1) {
      message += `  #${i + 1}`;
      if (layer) {
        message += ` [${layer}]`;
      }
      message += ":\n";
    } else if (layer) {
      message += `  [${layer}]:\n`;
    } else {
      traceIndent = "  ";
    }
    message += formatIssueTrace(trace, traceIndent, !identicalLayers(trace));
  }

  return message;
}

export function handleIssues(
  issues: Issue[],
  throwErrors = true,
  forceColor = true,
) {
  const topLevelErrors = new Set();
  const topLevelWarnings = new Set();
  for (const issue of issues) {
    if (issue.severity === "error" || issue.severity === "fatal") {
      topLevelErrors.add(formatIssue(issue, forceColor));
    } else if (isRelevantWarning(issue)) {
      topLevelWarnings.add(formatIssue(issue, forceColor));
    }
  }

  if (topLevelWarnings.size !== 0) {
    const warnMsg = `Utoopack build encountered ${topLevelWarnings.size} warnings:\n${[...topLevelWarnings].join("\n")}`;
    console.warn(warnMsg);
  }

  if (topLevelErrors.size !== 0) {
    const errMsg = `Utoopack build failed with ${topLevelErrors.size} errors:\n${[...topLevelErrors].join("\n")}`;
    if (throwErrors) {
      throw new Error(errMsg);
    } else {
      console.error(errMsg);
    }
  }
}

function isRelevantWarning(issue: Issue): boolean {
  return issue.severity === "warning" && !isNodeModulesIssue(issue);
}

function isNodeModulesIssue(issue: Issue): boolean {
  if (issue.severity === "warning" && issue.stage === "config") {
    // Override for the externalize issue
    // `Package foo (serverExternalPackages or default list) can't be external`
    if (
      renderStyledStringToErrorAnsi(issue.title).includes("can't be external")
    ) {
      return false;
    }
  }

  return (
    issue.severity === "warning" &&
    (issue.filePath.match(/^(?:.*[\\/])?node_modules(?:[\\/].*)?$/) !== null ||
      issue.filePath.includes("@utoo/pack"))
  );
}
