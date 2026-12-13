import "./rare-ab.css";
import "./shared-y.css";
import "./shared-x.css";
import "./mixed.css";
import "./only-b.css";

globalThis.loadAsyncStyles = () => import("./async.js");
