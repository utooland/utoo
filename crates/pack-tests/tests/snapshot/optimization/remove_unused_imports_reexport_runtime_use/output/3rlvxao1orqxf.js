(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/optimization/remove_unused_imports_reexport_runtime_use/input/index.js [client] (ecmascript)",((__turbopack_context__) => {
"use strict";

// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/index.js [client] (ecmascript)
;
// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/component.js [client] (ecmascript) <internal part 4>
;
// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/component.js [client] (ecmascript) <internal part 0>
;
;
;
// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/node_modules/pkg/visibility.js [client] (ecmascript) <internal part 0>
;
function visibility(node, visible) {
    node.visible = visible;
}
;
;
;
;
function applyVisibility(node) {
    visibility(node, true);
    return node.visible;
}
;
;
// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/component.js [client] (ecmascript) <internal part 3>
;
// MERGED MODULE: [project]/optimization/remove_unused_imports_reexport_runtime_use/input/node_modules/pkg/selection.js [client] (ecmascript) <internal part 0>
;
function select(node) {
    return {
        append (name) {
            const child = {
                name
            };
            node.children.push(child);
            return child;
        }
    };
}
;
;
;
;
function renderTicks(node) {
    return select(node).append('tick').name;
}
;
;
;
const node = {
    children: [],
    visible: false
};
console.log(renderTicks(node), applyVisibility(node));
__turbopack_context__.s([], "[project]/optimization/remove_unused_imports_reexport_runtime_use/input/index.js [client] (ecmascript)");
})]);

//# sourceMappingURL=3rlvxao1orqxf.js.map