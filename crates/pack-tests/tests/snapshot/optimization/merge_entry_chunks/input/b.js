import { shared } from "./shared";

globalThis.result = "b:" + shared;
globalThis.load = () => import("./lazy");
