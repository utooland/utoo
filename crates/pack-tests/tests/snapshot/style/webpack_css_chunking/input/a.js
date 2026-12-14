import "./base.css";
import "./before-a.css";
import "./shared-x.css";
import "./rare-ab.css";
import "./mixed.css";
import "./after-a.css";
import "./late.css";

globalThis.loadAsyncStyles = () => import("./async.js");
