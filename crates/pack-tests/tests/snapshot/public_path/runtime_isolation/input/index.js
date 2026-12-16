globalThis.__runtimePublicPathTest = {
  loadStyle: (url) => __turbopack_load_by_url__(url),
  loadFirst: () => import("./first.js"),
  loadSecond: () => import("./second.js"),
  setPublicPath(path) {
    __webpack_public_path__ = path;
  },
  getPublicPath() {
    return __webpack_public_path__;
  },
};
