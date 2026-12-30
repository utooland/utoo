import { describe, expect, it, vi } from "vitest";
import {
  compatOptionsFromWebpack,
  type SerializedRuleCondition,
  serializeModuleRules,
  serializeRuleCondition,
  type TurbopackRuleCondition,
} from "../index";

describe("serializeRuleCondition", () => {
  it("serializes builtin, logical, glob/constant, and RegExp conditions", () => {
    const condition: TurbopackRuleCondition = {
      all: [
        { not: "foreign" },
        {
          any: [
            { path: "./src/main.tsx" },
            { path: /^src\/pages\/.*\.tsx$/i },
            { content: /fonts\.googleapis\.com\/css2/g },
            { query: "?raw" },
            { query: /^\?inline$/ },
            { contentType: "text/css" },
            { contentType: /^image\// },
          ],
        },
      ],
    };

    const serialized = serializeRuleCondition(condition);
    expect(serialized).toEqual({
      all: [
        { not: "foreign" },
        {
          any: [
            { path: { type: "glob", value: "./src/main.tsx" } },
            {
              path: {
                type: "regex",
                value: { source: "^src\\/pages\\/.*\\.tsx$", flags: "i" },
              },
            },
            {
              content: {
                source: "fonts\\.googleapis\\.com\\/css2",
                flags: "g",
              },
            },
            { query: { type: "constant", value: "?raw" } },
            {
              query: {
                type: "regex",
                value: { source: "^\\?inline$", flags: "" },
              },
            },
            { contentType: { type: "glob", value: "text/css" } },
            {
              contentType: {
                type: "regex",
                value: { source: "^image\\/", flags: "" },
              },
            },
          ],
        },
      ],
    });
  });

  it("is idempotent for pre-serialized wire-format objects", () => {
    const preSerialized: SerializedRuleCondition = {
      all: [
        { not: "foreign" },
        {
          path: { type: "glob", value: "./src/main.tsx" },
          content: { source: "react-dom/client", flags: "i" },
          query: { type: "constant", value: "?url" },
          contentType: {
            type: "regex",
            value: { source: "^text/", flags: "" },
          },
        },
        {
          path: {
            type: "regex",
            value: { source: "\\[id\\]\\.tsx$", flags: "" },
          },
          query: {
            type: "regex",
            value: { source: "inline", flags: "i" },
          },
          contentType: { type: "glob", value: "application/*" },
        },
      ],
    };

    const first = serializeRuleCondition(preSerialized);
    const second = serializeRuleCondition(first);

    expect(first).toEqual(preSerialized);
    expect(second).toEqual(preSerialized);
  });

  it("preserves a literal __proto__ glob through a JSON round trip", () => {
    const serialized = serializeModuleRules({
      ["__proto__"]: { type: "raw", condition: { path: "./__proto__" } },
      "*.txt": ["text-loader"],
    });

    const rules = JSON.parse(JSON.stringify(serialized));
    expect(Object.keys(rules)).toEqual(["__proto__", "*.txt"]);
    expect(rules["__proto__"]).toEqual({
      type: "raw",
      condition: { path: { type: "glob", value: "./__proto__" } },
    });
  });

  it("serializes compatOptionsFromWebpack() rules without producing empty RegExp objects", () => {
    const { config: compat } = compatOptionsFromWebpack({
      webpackMode: true,
      module: {
        rules: [
          {
            test: /\.svg$/i,
            include: /src\/assets/,
            exclude: /node_modules/,
            use: ["@svgr/webpack"],
          },
        ],
      },
    });

    const rules = compat.module!.rules!;
    const serialized = serializeModuleRules(rules);
    const roundTripped = JSON.parse(JSON.stringify(serialized));

    expect(roundTripped["*.svg"].condition).toEqual({
      all: [
        {
          path: {
            type: "regex",
            value: { source: "\\.svg$", flags: "i" },
          },
        },
        {
          path: {
            type: "regex",
            value: { source: "src\\/assets", flags: "" },
          },
        },
        {
          not: {
            path: {
              type: "regex",
              value: { source: "node_modules", flags: "" },
            },
          },
        },
      ],
    });
  });

  it("does not mutate caller rules and invokes checkLoaderItem when provided", () => {
    const checkLoaderItem = vi.fn();
    const originalCondition: TurbopackRuleCondition = {
      path: "*.tsx",
      content: /foo/,
    };
    const originalRules = {
      "*.tsx": [
        {
          condition: originalCondition,
          loaders: [{ loader: "my-loader", options: { a: 1 } }],
        },
        "shorthand-loader",
      ],
    };

    const serialized = serializeModuleRules(originalRules, { checkLoaderItem });

    expect(originalRules["*.tsx"][0]).toEqual({
      condition: originalCondition,
      loaders: [{ loader: "my-loader", options: { a: 1 } }],
    });
    expect(originalCondition).toEqual({
      path: "*.tsx",
      content: /foo/,
    });
    expect(serialized["*.tsx"][0].condition).toEqual({
      path: { type: "glob", value: "*.tsx" },
      content: { source: "foo", flags: "" },
    });
    expect(serialized["*.tsx"][1]).toBe("shorthand-loader");
    expect(checkLoaderItem).toHaveBeenCalledTimes(2);
    expect(checkLoaderItem).toHaveBeenNthCalledWith(
      1,
      { loader: "my-loader", options: { a: 1 } },
      "*.tsx",
    );
    expect(checkLoaderItem).toHaveBeenNthCalledWith(
      2,
      "shorthand-loader",
      "*.tsx",
    );
  });
});
