"use strict";

const path = require("node:path");
const { workerData } = require("node:worker_threads");
const runner = require("./LoaderRunner");
const projectPrefix = path.resolve("/", workerData.projectRoot).replace(/\/?$/, "/");

exports.getContext = runner.getContext;
exports.runLoaders = function runLoaders(options, callback) {
  runner.runLoaders(options, (error, result) => {
    // The Web worker resolves loaders outside Turbopack. Report the inputs
    // after running the loaders so clearDependencies() cannot erase them.
    const root = options.context.rootContext + "/";
    for (const { loader } of options.loaders) {
      // Absolute requests can use the physical OPFS cwd. Only dependency
      // records belong under Turbopack's virtual project root.
      let file = loader;
      if (!file.startsWith(root)) {
        if (!file.startsWith(projectPrefix)) continue;
        file = root + file.slice(projectPrefix.length);
      }
      result.fileDependencies.push(file);
      const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file);
      if (match) result.fileDependencies.push(match[1] + "/package.json");
    }
    callback(error, result);
  });
};
