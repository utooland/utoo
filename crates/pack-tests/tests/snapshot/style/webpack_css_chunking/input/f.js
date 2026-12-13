import "./only-f.css";

globalThis.loadMixedStyles = () => import("./async.js");
