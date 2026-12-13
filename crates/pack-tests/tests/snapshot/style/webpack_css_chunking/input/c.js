import "./shared-x.css";
import "./shared-y.css";
import "./only-c.css";
import "./mixed.css";

globalThis.loadAsyncStyles = () => import("./async.js");
