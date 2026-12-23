export async function loadLazy() {
  return import("./lazy");
}

export function loadLeft() {
  return import(/* webpackChunkName: "controls" */ "./left");
}

export function loadRight() {
  return import(/* turbopackChunkName: "controls" */ "./right");
}
