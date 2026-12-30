import { describe, expect, it } from "vitest";
import { compatOptionsFromWebpack } from "../webpackCompat";

describe("webpack dev server", () => {
  it("preserves explicit HMR origins without adopting wildcard host rules", () => {
    const allowedHmrOrigins = ["https://localhost:8000"];
    const { config } = compatOptionsFromWebpack({
      webpackMode: true,
      devServer: { allowedHosts: "all", allowedHmrOrigins },
    });
    expect(config.devServer).toStrictEqual({ allowedHmrOrigins });
  });

  it.each([
    { shareAsyncChunks: true, shareAsyncCss: false, lazyDynamicImports: false },
    { shareAsyncChunks: false, shareAsyncCss: true, lazyDynamicImports: true },
    {},
  ])("preserves independent async chunk options %o", (options) => {
    const devServer = { hot: true, dynamicHmrChunkLists: false, ...options };
    const { config } = compatOptionsFromWebpack({
      webpackMode: true,
      devServer,
    });
    expect(config.devServer).toStrictEqual(devServer);
  });
});

describe("webpack resolve conditions", () => {
  it("enables the webpack condition without an explicit resolve config", () => {
    const { config } = compatOptionsFromWebpack({ webpackMode: true });
    expect(config.resolve).toMatchObject({ webpackCondition: true });
  });

  it.each([
    { conditionNames: ["custom", "..."], enabled: true },
    { conditionNames: ["webpack"], enabled: true },
    { conditionNames: ["browser", "production"], enabled: false },
    { conditionNames: [], enabled: false },
  ])(
    "respects conditionNames $conditionNames",
    ({ conditionNames, enabled }) => {
      const { config } = compatOptionsFromWebpack({
        webpackMode: true,
        resolve: {
          alias: { example$: "./example.js" },
          extensions: [".js"],
          conditionNames,
        },
      });
      expect(JSON.parse(JSON.stringify(config.resolve))).toEqual({
        alias: { example: "./example.js" },
        extensions: [".js"],
        webpackCondition: enabled,
      });
    },
  );
});

function convert(
  splitChunks: unknown,
  mode: "production" | "development" = "production",
) {
  return compatOptionsFromWebpack({
    webpackMode: true,
    mode,
    optimization: { splitChunks },
  }).config.optimization?.splitChunks;
}

describe("webpack initial common CSS", () => {
  const common = { name: "common", minChunks: 3 };
  const splitChunks = {
    chunks: "initial",
    cacheGroups: {
      common: { ...common, reuseExistingChunk: true, priority: -15 },
      defaultVendors: { name: "vendors", test: /node_modules/, minChunks: 3 },
      default: { chunks: () => false },
    },
  };

  it("keeps the existing common rule through native overrides", () => {
    const converted = convert(splitChunks);
    const merged = { ...converted, js: { maxMergeChunkSize: 30000 }, css: {} };
    expect(JSON.parse(JSON.stringify(merged))).toEqual({
      chunks: "initial",
      cacheGroups: { common },
      js: { maxMergeChunkSize: 30000 },
      css: {},
    });
  });

  it("does not activate for framework presets with an initial group only", () => {
    const group = { name: "common", chunks: "initial", minChunks: 2 };
    for (const preset of [group, { ...group, enforce: true }]) {
      const cacheGroups = { common: preset };
      expect(convert({ chunks: "all", cacheGroups })).toBeUndefined();
      expect(convert({ cacheGroups })).toBeUndefined();
    }
  });

  it("inherits minChunks within an initial split policy", () => {
    expect(
      convert({
        chunks: "initial",
        minChunks: 4,
        cacheGroups: { common: { name: "common", chunks: "initial" } },
      }),
    ).toEqual({
      chunks: "initial",
      cacheGroups: { common: { name: "common", minChunks: 4 } },
    });
  });

  it("leaves non-matching builds alone", () => {
    expect(convert(splitChunks, "development")).toBeUndefined();
    expect(
      convert({
        chunks: "initial",
        minChunks: 3,
        cacheGroups: {
          common() {
            return false;
          },
        },
      }),
    ).toBeUndefined();
    expect(convert(false)).toBeUndefined();
    expect(convert(undefined)).toBeUndefined();
    for (const rule of [
      false,
      { ...common, chunks: "async" },
      { ...common, chunks: () => true },
      { ...common, test: /foo/ },
      { ...common, type: "javascript/auto" },
      { ...common, layer: "other" },
      { ...common, name: () => "common" },
      { ...common, minChunks: 0 },
      { ...common, minChunks: 2.5 },
    ]) {
      expect(
        convert({ chunks: "initial", cacheGroups: { common: rule } }),
      ).toBeUndefined();
    }
  });
});
