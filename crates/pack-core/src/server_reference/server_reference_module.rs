use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkGroupType, ChunkItem, ChunkType, ChunkableModule, ChunkingContext,
        ChunkingType,
    },
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    output::OutputAssetsReference,
    reference::{ModuleReference, ModuleReferences},
    resolve::ModuleResolveResult,
    source::OptionSource,
};
use turbopack_ecmascript::chunk::{
    EcmascriptChunkItem, EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptChunkType,
    EcmascriptExports,
};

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

#[turbo_tasks::value_impl]
impl ChunkableModule for ServerReferenceModule {
    #[turbo_tasks::function]
    async fn as_chunk_item(
        self: ResolvedVc<Self>,
        _module_graph: Vc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Result<Vc<Box<dyn ChunkItem>>> {
        Ok(Vc::upcast(
            ServerReferenceChunkItem {
                inner_module: self,
                chunking_context,
            }
            .cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for ServerReferenceModule {
    #[turbo_tasks::function]
    fn get_exports(&self) -> Vc<EcmascriptExports> {
        // Empty exports — the client proxy uses callServer stubs, not these exports
        EcmascriptExports::None.cell()
    }

    #[turbo_tasks::function]
    fn chunk_item_content(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        // Empty — this module is a graph marker, not real code
        Ok(EcmascriptChunkItemContent::default().cell())
    }
}

/// Chunk item that produces empty content for the client bundle.
#[turbo_tasks::value]
struct ServerReferenceChunkItem {
    inner_module: ResolvedVc<ServerReferenceModule>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for ServerReferenceChunkItem {}

#[turbo_tasks::value_impl]
impl ChunkItem for ServerReferenceChunkItem {
    #[turbo_tasks::function]
    fn asset_ident(&self) -> Vc<AssetIdent> {
        self.inner_module.ident()
    }

    fn chunking_context(&self) -> Vc<Box<dyn ChunkingContext>> {
        *self.chunking_context
    }

    fn ty(&self) -> Vc<Box<dyn ChunkType>> {
        Vc::upcast(Vc::<EcmascriptChunkType>::default())
    }

    #[turbo_tasks::function]
    fn module(&self) -> Vc<Box<dyn Module>> {
        Vc::upcast(*self.inner_module)
    }
}

#[async_trait]
#[turbo_tasks::value_impl]
impl EcmascriptChunkItem for ServerReferenceChunkItem {
    async fn content_with_async_module_info(
        &self,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        Ok(EcmascriptChunkItemContent::default().cell())
    }
}
