use anyhow::{Result, bail};
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack::{ModuleAssetContext, transition::Transition};
use turbopack_core::{
    compile_time_info::CompileTimeInfo,
    context::{AssetContext, ProcessResult},
    ident::Layer,
    module::Module,
    reference_type::ReferenceType,
    source::Source,
};
use turbopack_ecmascript::chunk::EcmascriptChunkPlaceable;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

use turbopack::module_options::ModuleOptionsContext;

use super::server_reference_module::ServerReferenceModule;

/// Transition that processes a `"use server"` module in a server-side
/// (Node.js) `ModuleAssetContext`.
///
/// When the client graph encounters a `"use server"` module, the
/// `ServerDirectiveTransformer` replaces it with a proxy and attaches
/// a `__turbopack_transition__: "server-reference"` annotation.
/// Turbopack looks up this named transition and calls `process()`,
/// which re-processes the *original* source in the server context
/// and wraps it in a `ServerReferenceModule`.
#[turbo_tasks::value(shared)]
pub struct ServerReferenceTransition {
    server_compile_time_info: ResolvedVc<CompileTimeInfo>,
    server_module_options_context: ResolvedVc<ModuleOptionsContext>,
    server_resolve_options_context: ResolvedVc<ResolveOptionsContext>,
}

#[turbo_tasks::value_impl]
impl ServerReferenceTransition {
    #[turbo_tasks::function]
    pub fn new(
        server_compile_time_info: ResolvedVc<CompileTimeInfo>,
        server_module_options_context: ResolvedVc<ModuleOptionsContext>,
        server_resolve_options_context: ResolvedVc<ResolveOptionsContext>,
    ) -> Vc<Self> {
        ServerReferenceTransition {
            server_compile_time_info,
            server_module_options_context,
            server_resolve_options_context,
        }
        .cell()
    }

    /// Both explicit entries and proxy targets resolve through the same
    /// server layer, without inheriting the caller's client transitions.
    #[turbo_tasks::function]
    pub fn server_context(&self) -> Vc<ModuleAssetContext> {
        ModuleAssetContext::new(
            Vc::default(),
            *self.server_compile_time_info,
            *self.server_module_options_context,
            *self.server_resolve_options_context,
            Layer::new_with_user_friendly_name(rcstr!("server"), rcstr!("Nodejs")),
        )
    }
}

#[turbo_tasks::value_impl]
impl Transition for ServerReferenceTransition {
    /// Override process_context to use a server-specific layer.
    ///
    /// The default impl inherits the caller's layer (e.g. `[client]`), which
    /// would cause duplicate idents since the proxy module also lives in
    /// `[client]`. We switch to `[server]` so the server-processed module
    /// gets a distinct ident like `actions.ts [server] (ecmascript)`.
    #[turbo_tasks::function]
    fn process_context(
        self: Vc<Self>,
        _module_asset_context: Vc<ModuleAssetContext>,
    ) -> Vc<ModuleAssetContext> {
        self.server_context()
    }

    #[turbo_tasks::function]
    async fn process(
        self: Vc<Self>,
        source: Vc<Box<dyn Source>>,
        _context: Vc<ModuleAssetContext>,
        _reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        // The proxy's side-effect import denotes a server entry. Processing
        // it as an evaluation-only import would discard the target before
        // this transition can wrap it in a sideEffects: false package.
        let result = self
            .server_context()
            .process(source, ReferenceType::Entry(Default::default()));
        let ProcessResult::Module(module) = *result.await? else {
            return Ok(result);
        };

        let Some(server_module) =
            ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(module)
        else {
            bail!("server reference module is not ecmascript chunk placeable");
        };

        let ident = module.ident().to_resolved().await?;

        let marker = ServerReferenceModule::new(*ident, *server_module)
            .to_resolved()
            .await?;
        Ok(ProcessResult::Module(ResolvedVc::upcast(marker)).cell())
    }
}
