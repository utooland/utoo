use anyhow::Result;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbopack_core::{
    chunk::{ChunkGroupType, ChunkingType},
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    reference::{ModuleReference, ModuleReferences},
    resolve::ModuleResolveResult,
    source::OptionSource,
};
use turbopack_ecmascript::chunk::EcmascriptChunkPlaceable;

/// The client proxy's ghost import exposes its server implementation to
/// graph traversals. Only the server chunking context emits that module.
#[turbo_tasks::value]
pub struct ServerReferenceModule {
    pub server_ident: ResolvedVc<AssetIdent>,
    pub server_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
}

#[turbo_tasks::value_impl]
impl ServerReferenceModule {
    #[turbo_tasks::function]
    pub fn new(
        server_ident: ResolvedVc<AssetIdent>,
        server_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    ) -> Vc<Self> {
        ServerReferenceModule {
            server_ident,
            server_module,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl Module for ServerReferenceModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident = self
            .server_ident
            .owned()
            .await?
            .with_modifier(rcstr!("server reference"));

        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn references(&self) -> Vc<ModuleReferences> {
        Vc::cell(vec![ResolvedVc::upcast(
            ServerReference {
                module: ResolvedVc::upcast(self.server_module),
            }
            .resolved_cell(),
        )])
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        // Side-effectful to ensure it's not tree-shaken from the graph
        ModuleSideEffects::SideEffectful.cell()
    }
}

#[turbo_tasks::value]
#[derive(ValueToString)]
#[value_to_string("server reference to {}", self.module.ident())]
struct ServerReference {
    module: ResolvedVc<Box<dyn Module>>,
}

#[turbo_tasks::value_impl]
impl ModuleReference for ServerReference {
    #[turbo_tasks::function]
    fn resolve_reference(&self) -> Vc<ModuleResolveResult> {
        *ModuleResolveResult::module(self.module)
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Isolated {
            _ty: ChunkGroupType::Entry,
            merge_tag: None,
        })
    }
}
