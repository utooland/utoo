export async function loadLazy() {
  return import("./lazy");
}

export async function loadOther() {
  return import("./other");
}
