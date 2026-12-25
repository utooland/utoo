import { describe, expect, it } from "vitest";
import {
  formatImportTraces,
  formatIssue,
  handleIssues,
  type Issue,
  type PlainTrace,
  type PlainTraceItem,
} from "../issue";

function traceItem(
  path: string,
  layer?: string | null,
  fsName = "project",
): PlainTraceItem {
  return {
    fsName,
    rootPath: "/project",
    path,
    layer,
  };
}

function createBaseIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    severity: "error",
    stage: "resolve",
    filePath: "[project]/node_modules/debug/src/common.js",
    title: {
      type: "text",
      value: "Module not found: Can't resolve 'ms'",
    },
    documentationLink: "",
    ...overrides,
  };
}

describe("formatImportTraces", () => {
  it("returns empty string for missing or empty traces", () => {
    expect(formatImportTraces(undefined)).toBe("");
    expect(formatImportTraces([])).toBe("");
    expect(formatImportTraces([[]])).toBe("");
  });

  it("ignores malformed runtime entries safely", () => {
    expect(formatImportTraces("invalid" as unknown as PlainTrace[])).toBe("");
    expect(
      formatImportTraces([
        null as unknown as PlainTrace,
        [{ trace: "source.js" }] as unknown as PlainTrace,
      ]),
    ).toBe("");
  });

  it("formats a single trace without layers", () => {
    const trace: PlainTrace = [
      traceItem("node_modules/debug/src/common.js"),
      traceItem("src/App.tsx"),
      traceItem("virtual/entry.js", undefined, "virtual"),
    ];
    expect(formatImportTraces([trace])).toBe(
      `Import trace:
  ./node_modules/debug/src/common.js
  ./src/App.tsx
  [virtual]/virtual/entry.js

`,
    );
  });

  it("formats a single trace with identical layers without repeating layer labels", () => {
    const trace: PlainTrace = [
      traceItem("src/app/page.ts", "client"),
      traceItem("src/lib/foo.ts", "client"),
    ];
    expect(formatImportTraces([trace])).toBe(
      `Import trace:
  client:
    ./src/app/page.ts
    ./src/lib/foo.ts

`,
    );
  });

  it("prints per-item layers when a trace mixes layers or omits some", () => {
    const trace: PlainTrace = [
      traceItem("src/app/page.ts", "client"),
      traceItem("src/shared/util.ts", null),
      traceItem("src/server/data.ts", "ssr"),
    ];
    expect(formatImportTraces([trace])).toBe(
      `Import trace:
  client:
    ./src/app/page.ts [client]
    ./src/shared/util.ts
    ./src/server/data.ts [ssr]

`,
    );
  });

  it("groups multiple traces by distinct root layer", () => {
    const traces: PlainTrace[] = [
      [
        traceItem("src/app/page.ts", "client"),
        traceItem("src/lib/foo.ts", "client"),
      ],
      [traceItem("src/app/page.ts", "ssr"), traceItem("src/lib/bar.ts", "ssr")],
    ];
    expect(formatImportTraces(traces)).toBe(
      `Import traces:
  client:
    ./src/app/page.ts
    ./src/lib/foo.ts

  ssr:
    ./src/app/page.ts
    ./src/lib/bar.ts

`,
    );
  });

  it("disambiguates multiple traces with identical or missing root layers using indices", () => {
    const tracesWithSameLayer: PlainTrace[] = [
      [
        traceItem("src/app/a.ts", "client"),
        traceItem("src/lib/foo.ts", "client"),
      ],
      [
        traceItem("src/app/b.ts", "client"),
        traceItem("src/lib/bar.ts", "client"),
      ],
    ];
    expect(formatImportTraces(tracesWithSameLayer)).toBe(
      `Import traces:
  #1 [client]:
    ./src/app/a.ts
    ./src/lib/foo.ts

  #2 [client]:
    ./src/app/b.ts
    ./src/lib/bar.ts

`,
    );

    const tracesWithoutLayer: PlainTrace[] = [
      [traceItem("src/app/a.ts")],
      [traceItem("src/app/b.ts")],
    ];
    expect(formatImportTraces(tracesWithoutLayer)).toBe(
      `Import traces:
  #1:
    ./src/app/a.ts

  #2:
    ./src/app/b.ts

`,
    );
  });
});

describe("formatIssue and handleIssues with importTraces", () => {
  it("renders import trace before documentationLink", () => {
    const issue = createBaseIssue({
      documentationLink: "https://example.test/docs/module-not-found",
      importTraces: [
        [
          traceItem("node_modules/debug/src/common.js"),
          traceItem("src/components/Markdown.tsx"),
        ],
      ],
    });
    expect(formatIssue(issue, false)).toBe(
      `./node_modules/debug/src/common.js
Module not found: Can't resolve 'ms'
Import trace:
  ./node_modules/debug/src/common.js
  ./src/components/Markdown.tsx

https://example.test/docs/module-not-found

`,
    );
  });

  it("omits import trace section when importTraces is empty", () => {
    const issue = createBaseIssue({
      importTraces: [],
      documentationLink: "https://example.test/docs/module-not-found",
    });
    expect(formatIssue(issue, false)).toBe(
      `./node_modules/debug/src/common.js
Module not found: Can't resolve 'ms'
https://example.test/docs/module-not-found

`,
    );
  });

  it("includes import trace in errors thrown by handleIssues", () => {
    const issue = createBaseIssue({
      importTraces: [
        [
          traceItem("node_modules/debug/src/common.js"),
          traceItem("src/components/Markdown.tsx"),
        ],
      ],
    });
    expect(() => handleIssues([issue], true, false)).toThrow(
      /Import trace:\n  \.\/node_modules\/debug\/src\/common\.js\n  \.\/src\/components\/Markdown\.tsx/,
    );
  });
});
