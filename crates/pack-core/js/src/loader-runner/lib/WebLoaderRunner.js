"use strict";

const runner = require("./LoaderRunner");

exports.getContext = runner.getContext;
exports.runLoaders = function runLoaders(options, callback) {
  runner.runLoaders(options, (error, result) => {
    // The Web worker resolves loaders outside Turbopack. Report the inputs
    // after running the loaders so clearDependencies() cannot erase them.
    for (const { loader } of options.loaders) {
      if (loader.startsWith("/")) {
        result.fileDependencies.push(loader);
        const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(loader);
        if (match) result.fileDependencies.push(match[1] + "/package.json");
      }
    }
    callback(error, result);
  });
};
