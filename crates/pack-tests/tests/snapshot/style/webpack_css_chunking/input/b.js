import "./base.css";
import "./rare-ab.css";
import "./shared-y.css";
import "./shared-x.css";
import "./mixed.css";
import "./only-b.css";
import "./late.css";

globalThis.loadAsyncStyles = () => import("./async.js");
