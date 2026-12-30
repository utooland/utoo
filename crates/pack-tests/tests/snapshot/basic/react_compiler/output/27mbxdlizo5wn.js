(()=>{"use strict";(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/basic/react_compiler/input/index.jsx [client] (ecmascript)",((__turbopack_context__) => {


var __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/node_modules/react/jsx-runtime.js [client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$compiler$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/node_modules/react/compiler-runtime.js [client] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$index$2e$js__$5b$client$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/node_modules/react/index.js [client] (ecmascript)");
const __TURBOPACK__imported__binding__c__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$compiler$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$compiler$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__["c"];
const __TURBOPACK__imported__binding__useState__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$index$2e$js__$5b$client$5d$__$28$ecmascript$29$__ = /*#__PURE__*/ __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$index$2e$js__$5b$client$5d$__$28$ecmascript$29$__["f"];
const /*#__PURE__*/ { "s": __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__, "j": __TURBOPACK__imported__binding__jsxs__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__ } = __TURBOPACK__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__;
;
;
;
function Counter(t0) {
    const $ = __TURBOPACK__imported__binding__c__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$compiler$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__(10);
    const { initialCount } = t0;
    const [count, setCount] = __TURBOPACK__imported__binding__useState__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$index$2e$js__$5b$client$5d$__$28$ecmascript$29$__(initialCount);
    const doubled = count * 2;
    let t1;
    if ($[0] !== count) {
        t1 = /*#__PURE__*/ __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__("p", {
            children: count
        });
        $[0] = count;
        $[1] = t1;
    } else {
        t1 = $[1];
    }
    let t2;
    if ($[2] !== doubled) {
        t2 = /*#__PURE__*/ __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__("p", {
            children: doubled
        });
        $[2] = doubled;
        $[3] = t2;
    } else {
        t2 = $[3];
    }
    let t3;
    if ($[4] !== count) {
        t3 = /*#__PURE__*/ __TURBOPACK__imported__binding__jsx__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__("button", {
            onClick: ()=>setCount(count + 1),
            children: "increment"
        });
        $[4] = count;
        $[5] = t3;
    } else {
        t3 = $[5];
    }
    let t4;
    if ($[6] !== t1 || $[7] !== t2 || $[8] !== t3) {
        t4 = /*#__PURE__*/ __TURBOPACK__imported__binding__jsxs__from__imported__module__$5b$project$5d2f$node_modules$2f$react$2f$jsx$2d$runtime$2e$js__$5b$client$5d$__$28$ecmascript$29$__("div", {
            children: [
                t1,
                t2,
                t3
            ]
        });
        $[6] = t1;
        $[7] = t2;
        $[8] = t3;
        $[9] = t4;
    } else {
        t4 = $[9];
    }
    return t4;
}
console.log(Counter);
__turbopack_context__.s([
    "Counter",
    0,
    Counter
]);
}),"[project]/node_modules/react/compiler-runtime.js [client] (ecmascript)",((__turbopack_context__) => {


function c(size) {
    return new Array(size);
}
__turbopack_context__.s([
    "c",
    0,
    c
]);
}),"[project]/node_modules/react/index.js [client] (ecmascript)",((__turbopack_context__) => {


function jsx() {
    return 'purposefully empty stub for react/index.js';
}
function useState(initialState) {
    return [
        initialState,
        ()=>{}
    ];
}
__turbopack_context__.s([
    "f",
    0,
    useState
]);
}),"[project]/node_modules/react/jsx-runtime.js [client] (ecmascript)",((__turbopack_context__) => {


function jsx() {
    return 'purposefully empty stub for react/jsx-runtime.js';
}
function jsxs() {
    return 'purposefully empty stub for react/jsx-runtime.js';
}
__turbopack_context__.s([
    "j",
    0,
    jsxs,
    "s",
    0,
    jsx
]);
})]);})()

//# sourceMappingURL=27mbxdlizo5wn.js.map