import { describe, expect, it, vi } from "vitest";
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

  it("prints per-item layers when leading items omit layer or use empty string", () => {
    const leadingNull: PlainTrace = [
      traceItem("src/a.ts", null),
      traceItem("src/b.ts", "client"),
      traceItem("src/c.ts", "client"),
    ];
    expect(formatImportTraces([leadingNull])).toBe(
      `Import trace:
  client:
    ./src/a.ts
    ./src/b.ts [client]
    ./src/c.ts [client]

`,
    );

    const leadingUndefined: PlainTrace = [
      traceItem("src/a.ts", undefined),
      traceItem("src/b.ts", "ssr"),
    ];
    expect(formatImportTraces([leadingUndefined])).toBe(
      `Import trace:
  ssr:
    ./src/a.ts
    ./src/b.ts [ssr]

`,
    );

    const leadingEmpty: PlainTrace = [
      traceItem("src/a.ts", ""),
      traceItem("src/b.ts", "client"),
    ];
    expect(formatImportTraces([leadingEmpty])).toBe(
      `Import trace:
  client:
    ./src/a.ts
    ./src/b.ts [client]

`,
    );
  });

  it("prints per-item layers when middle or trailing items omit layer", () => {
    const trailingNull: PlainTrace = [
      traceItem("src/a.ts", "client"),
      traceItem("src/b.ts", null),
    ];
    expect(formatImportTraces([trailingNull])).toBe(
      `Import trace:
  client:
    ./src/a.ts [client]
    ./src/b.ts

`,
    );

    const trailingEmpty: PlainTrace = [
      traceItem("src/a.ts", "client"),
      traceItem("src/b.ts", ""),
    ];
    expect(formatImportTraces([trailingEmpty])).toBe(
      `Import trace:
  client:
    ./src/a.ts [client]
    ./src/b.ts

`,
    );

    const middleUndefined: PlainTrace = [
      traceItem("src/a.ts", "client"),
      traceItem("src/b.ts", undefined),
      traceItem("src/c.ts", "client"),
    ];
    expect(formatImportTraces([middleUndefined])).toBe(
      `Import trace:
  client:
    ./src/a.ts [client]
    ./src/b.ts
    ./src/c.ts [client]

`,
    );
  });

  it("treats traces containing only empty, null, or undefined layers as unlayered", () => {
    const trace: PlainTrace = [
      traceItem("src/a.ts", ""),
      traceItem("src/b.ts", null),
      traceItem("src/c.ts", undefined),
    ];
    expect(formatImportTraces([trace])).toBe(
      `Import trace:
  ./src/a.ts
  ./src/b.ts
  ./src/c.ts

`,
    );
  });

  it("handles mixed layered and unlayered multiple traces", () => {
    const traces: PlainTrace[] = [
      [
        traceItem("src/app/a.ts", "client"),
        traceItem("src/lib/foo.ts", "client"),
      ],
      [traceItem("src/app/b.ts"), traceItem("src/lib/bar.ts")],
    ];
    expect(formatImportTraces(traces)).toBe(
      `Import traces:
  #1 [client]:
    ./src/app/a.ts
    ./src/lib/foo.ts

  #2:
    ./src/app/b.ts
    ./src/lib/bar.ts

`,
    );
  });

  it("keeps per-item layer checks independent across distinct root layers", () => {
    const traces: PlainTrace[] = [
      [traceItem("src/a.ts", null), traceItem("src/b.ts", "client")],
      [traceItem("src/c.ts", "ssr"), traceItem("src/d.ts", "ssr")],
    ];
    expect(formatImportTraces(traces)).toBe(
      `Import traces:
  client:
    ./src/a.ts
    ./src/b.ts [client]

  ssr:
    ./src/c.ts
    ./src/d.ts

`,
    );
  });

  it("filters malformed entries while keeping valid traces in singular form", () => {
    const mixed = [
      [],
      null,
      [
        { trace: "ignored.js" },
        traceItem("src/valid.ts"),
        null,
        traceItem("src/entry.ts"),
      ],
    ] as unknown as PlainTrace[];
    expect(formatImportTraces(mixed)).toBe(
      `Import trace:
  ./src/valid.ts
  ./src/entry.ts

`,
    );
  });

  it("formats fsName boundaries for empty, project, and custom names", () => {
    const trace: PlainTrace = [
      traceItem("src/empty.ts", undefined, ""),
      traceItem("src/project.ts", undefined, "project"),
      traceItem("pkg/index.js", undefined, "external"),
      traceItem("mod.js", undefined, "virtual"),
    ];
    expect(formatImportTraces([trace])).toBe(
      `Import trace:
  ./src/empty.ts
  ./src/project.ts
  [external]/pkg/index.js
  [virtual]/mod.js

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

  it("renders description, importTraces, and documentationLink in order", () => {
    const issue = createBaseIssue({
      description: {
        type: "text",
        value: "Package 'ms' is missing from node_modules.",
      },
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
Package 'ms' is missing from node_modules.

Import trace:
  ./node_modules/debug/src/common.js
  ./src/components/Markdown.tsx

https://example.test/docs/module-not-found

`,
    );
  });

  it("logs import trace to console.error when throwErrors is false", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const issue = createBaseIssue({
        importTraces: [
          [
            traceItem("node_modules/debug/src/common.js"),
            traceItem("src/components/Markdown.tsx"),
          ],
        ],
      });
      handleIssues([issue], false, false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /Import trace:\n  \.\/node_modules\/debug\/src\/common\.js\n  \.\/src\/components\/Markdown\.tsx/,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("browser runtime safety without Node process global", () => {
  it("formats code frames, styled strings, and handleIssues when process is undefined", () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "process",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      Object.defineProperty(globalThis, "process", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      const errorIssue = createBaseIssue({
        filePath: "[project]/src/App.tsx",
        title: {
          type: "line",
          value: [
            { type: "strong", value: "Parsing ecmascript source code failed" },
            { type: "text", value: " in " },
            { type: "code", value: "src/App.tsx" },
          ],
        },
        description: {
          type: "stack",
          value: [
            { type: "text", value: "Expected ';', '}' or <eof>" },
            { type: "code", value: "const broken =" },
          ],
        },
        source: {
          source: {
            ident: "[project]/src/App.tsx",
            content: [
              "const a = 1;",
              "export function App() {",
              "  const broken = ;",
              "  return <div>{a}</div>;",
              "}",
            ].join("\n"),
          },
          range: {
            start: { line: 2, column: 17 },
            end: { line: 2, column: 18 },
          },
        },
      });

      const warningIssue = createBaseIssue({
        severity: "warning",
        filePath: "[project]/src/warn.ts",
        title: { type: "text", value: "Unused export" },
        source: {
          source: {
            ident: "[project]/src/warn.ts",
            content: "export const first = 1;\nexport const second = 2;\n",
          },
          range: {
            start: { line: 0, column: 7 },
            end: { line: 1, column: 13 },
          },
        },
      });

      const plainFormatted = formatIssue(errorIssue, false);
      expect(plainFormatted).toContain("./src/App.tsx:3:18");
      expect(plainFormatted).toContain("> 3 |   const broken = ;");
      expect(plainFormatted).toContain("^");
      expect(plainFormatted).not.toContain("\x1b[");

      const ansiFormatted = formatIssue(errorIssue, true);
      expect(ansiFormatted).toContain("\x1b[");
      expect(ansiFormatted).toContain("Parsing ecmascript source code failed");

      expect(() =>
        handleIssues([errorIssue, warningIssue], false, false),
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "process", originalDescriptor);
      }
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
