import { helper } from "conditional-package/helper";
const cjs = require("conditional-package/helper");
console.log(helper === cjs.helper, helper(), cjs.helper());
