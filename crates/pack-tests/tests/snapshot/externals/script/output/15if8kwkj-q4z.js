(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[externals]/EsmScript [external] (EsmScript@https://example.com/esm-script.js, script, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "0uubfg2a10pok.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[externals]/EsmScript [external] (EsmScript@https://example.com/esm-script.js, script)");
    });
});
}),"[externals]/_ [external] (_@https://gw.alipayobjects.com/os/lib/lodash/4.17.21/lodash.min.js, script, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "03y29bc1tdmpc.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[externals]/_ [external] (_@https://gw.alipayobjects.com/os/lib/lodash/4.17.21/lodash.min.js, script)");
    });
});
}),"[project]/externals/script/input/index.ts [client] (ecmascript)",((__turbopack_context__, module, exports) => {

const func = async ()=>{
    // @ts-ignore
    const _ = await __turbopack_context__.A("[externals]/_ [external] (_@https://gw.alipayobjects.com/os/lib/lodash/4.17.21/lodash.min.js, script, async loader)");
    console.log(Object.keys(_.default.omit({
        a: 1
    }, 'a')).length === 0);
    const esm = await __turbopack_context__.A("[externals]/EsmScript [external] (EsmScript@https://example.com/esm-script.js, script, async loader)");
    console.log(esm.default, esm.named);
};
func();
})]);

//# sourceMappingURL=15if8kwkj-q4z.js.map