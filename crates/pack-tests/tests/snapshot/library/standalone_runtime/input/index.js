export * from "external-value";
export { count, increment } from "./counter";

const modules = require.context("./items", false, /\.js$/);
export const keys = modules.keys();
export const read = (key) => modules(key).default;
export const url = import.meta.url;
