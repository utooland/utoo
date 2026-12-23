import "./base.css";
import "./shared-x.css";
import "./shared-y.css";
import "./only-c.css";
import "./mixed.css";
import "./late.css";

globalThis.loadAsyncStyles = () => import("./async.js");
