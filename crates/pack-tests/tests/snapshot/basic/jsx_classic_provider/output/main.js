((__UTOOPACK__) => {
// Dummy runtime
})([
["main.js",

"[project]/basic/jsx_classic_provider/input/ambient.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["m"];
const ambient = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "ambient declaration");
__turbopack_context__.s([
    "f",
    0,
    ambient
]);
}),
"[project]/basic/jsx_classic_provider/input/automatic-runtime/jsx-runtime.js [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

function jsx(type, props) {
    return {
        factory: "automatic",
        type,
        children: [
            props.children
        ]
    };
}
;
__turbopack_context__.s([
    "f",
    0,
    jsx
]);
}),
"[project]/basic/jsx_classic_provider/input/automatic.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

/** @jsxRuntime automatic */ /** @jsxImportSource ./automatic-runtime */ var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2d$runtime$2f$jsx$2d$runtime$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/automatic-runtime/jsx-runtime.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2d$runtime$2f$jsx$2d$runtime$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2d$runtime$2f$jsx$2d$runtime$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["f"];
;
const automatic = /*#__PURE__*/ __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2d$runtime$2f$jsx$2d$runtime$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__("section", {
    children: "automatic directive"
});
__turbopack_context__.s([
    "f",
    0,
    automatic
]);
}),
"[project]/basic/jsx_classic_provider/input/bare.jsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["m"];
const bareJsx = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "jsx");
const fragmentJsx = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement(__TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.Fragment, null, "jsx fragment");
__turbopack_context__.s([
    "P",
    0,
    bareJsx,
    "U",
    0,
    fragmentJsx
]);
}),
"[project]/basic/jsx_classic_provider/input/custom.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

/** @jsx factory */ /** @jsxFrag fragment */ const fragment = "custom-fragment";
function factory(type, props, ...children) {
    return {
        factory: "custom",
        type,
        children
    };
}
const custom = /*#__PURE__*/ factory(fragment, null, "custom pragma");
__turbopack_context__.s([
    "f",
    0,
    custom
]);
}),
"[project]/basic/jsx_classic_provider/input/factory.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

/** @jsx h */ var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedFactory__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["X"];
const providedFactory = /*#__PURE__*/ __TURBOPACK__imported__binding__providedFactory__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__("section", null, "provided factory");
__turbopack_context__.s([
    "f",
    0,
    providedFactory
]);
}),
"[project]/basic/jsx_classic_provider/input/imported.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__importedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["Z"];
;
const imported = /*#__PURE__*/ __TURBOPACK__imported__binding__importedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "imported binding");
__turbopack_context__.s([
    "f",
    0,
    imported
]);
}),
"[project]/basic/jsx_classic_provider/input/index.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$index$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__$3c$locals$3e$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/index.tsx [library-client] (ecmascript) <locals>");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$bare$2e$jsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/bare.jsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$imported$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/imported.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$type$2d$import$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/type-import.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$type$2d$namespace$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/type-namespace.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$value$2d$namespace$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/value-namespace.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$ambient$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/ambient.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$custom$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/custom.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$factory$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/factory.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/automatic.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$commonjs$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/commonjs.js [library-client] (ecmascript)");
__turbopack_context__.S([
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$ambient$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "ambient,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$automatic$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "automatic,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$bare$2e$jsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "bareJsx,P",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$index$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__$3c$locals$3e$__,
    "bareTsx,n",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$commonjs$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "commonJS,default",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$custom$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "custom,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$bare$2e$jsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "fragmentJsx,U",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$index$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__$3c$locals$3e$__,
    "fragmentTsx,h",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$imported$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "imported,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$factory$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "providedFactory,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$type$2d$import$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "typeImport,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$type$2d$namespace$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "typeNamespace,f",
    0,
    __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$value$2d$namespace$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__,
    "valueNamespace,f"
]);
}),
"[project]/basic/jsx_classic_provider/input/index.tsx [library-client] (ecmascript) <locals>", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$imported$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/imported.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$value$2d$namespace$2e$tsx__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/value-namespace.tsx [library-client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$commonjs$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/commonjs.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["m"];
const bareTsx = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "tsx");
const fragmentTsx = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement(__TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.Fragment, null, "tsx fragment");
;
;
;
;
;
;
;
;
;
;
__turbopack_context__.s([
    "h",
    0,
    fragmentTsx,
    "n",
    0,
    bareTsx
]);
}),
"[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

function createReact(factory) {
    return {
        Fragment: `${factory}-fragment`,
        createElement (type, props, ...children) {
            return {
                factory,
                type,
                children
            };
        }
    };
}
const providedReact = createReact("provider");
const importedReact = createReact("imported");
function providedFactory(type, props, ...children) {
    return {
        factory: "provided factory",
        type,
        children
    };
}
__turbopack_context__.s([
    "X",
    0,
    providedFactory,
    "Z",
    0,
    importedReact,
    "m",
    0,
    providedReact
]);
}),
"[project]/basic/jsx_classic_provider/input/type-import.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["m"];
const typeImport = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "type import");
__turbopack_context__.s([
    "f",
    0,
    typeImport
]);
}),
"[project]/basic/jsx_classic_provider/input/type-namespace.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

var __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __turbopack_context__.i("[project]/basic/jsx_classic_provider/input/react.js [library-client] (ecmascript)");
const __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__["m"];
const typeNamespace = /*#__PURE__*/ __TURBOPACK__imported__binding__providedReact__from__imported__module__$5b$project$5d2f$basic$2f$jsx_classic_provider$2f$input$2f$react$2e$js__$5b$library$2d$client$5d$__$28$ecmascript$29$__.createElement("section", null, "type namespace");
__turbopack_context__.s([
    "f",
    0,
    typeNamespace
]);
}),
"[project]/basic/jsx_classic_provider/input/value-namespace.tsx [library-client] (ecmascript)", ((__turbopack_context__) => {
"use strict";

(function(React) {
    function createElement(type, props, ...children) {
        return {
            factory: "namespace",
            type,
            children
        };
    }
    React.createElement = createElement;
})(React || (React = {}));
const valueNamespace = /*#__PURE__*/ React.createElement("section", null, "value namespace");
var React;
__turbopack_context__.s([
    "f",
    0,
    valueNamespace
]);
}),
"[project]/basic/jsx_classic_provider/input/commonjs.js [library-client] (ecmascript)", ((__turbopack_context__, module, exports) => {

if (1 < 2) {
    module.exports = 42;
    return;
}
module.exports = 0;
}),
],
["main.js", {"otherChunks":[],"runtimeModuleIds":["[project]/basic/jsx_classic_provider/input/index.tsx [library-client] (ecmascript)"]}],
]);


//# sourceMappingURL=main.js.map