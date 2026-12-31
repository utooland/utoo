mod entry_chunks;

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use pack_core::client::context::{
    get_client_module_options_context, get_client_resolve_options_context,
    get_client_runtime_entries,
};
use pack_core::config::{Platform, ServerEntry};
use pack_core::mode::Mode;
use pack_core::server_reference::server_reference_module::ServerReferenceModule;
use pack_core::server_reference::server_reference_transition::ServerReferenceTransition;
use rustc_hash::{FxHashMap, FxHashSet};

use pack_core::server::contexts::{
    get_server_module_options_context, get_server_resolve_options_context,
};
use pack_core::util::convert_to_project_relative;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Completion, JoinIterExt, NonLocalValue, ResolvedVc, TryJoinIterExt, ValueToString, Vc,
};
use turbopack::{
    ModuleAssetContext, module_options::ModuleOptionsContext, transition::TransitionOptions,
};
use turbopack_core::chunk::ChunkingContextExt;
use turbopack_core::output::OutputAssetsWithReferenced;
use turbopack_core::resolve::origin::ResolveOrigin;
use turbopack_core::{
    asset::Asset,
    chunk::{
        ChunkableModule, ChunkingContext, EvaluatableAsset, EvaluatableAssets,
        availability_info::AvailabilityInfo,
    },
    context::AssetContext,
    ident::{AssetIdent, Layer},
    module::{Module, Modules},
    module_graph::{
        GraphEntries, GraphTraversalAction, ModuleGraph,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::OutputAssets,
    reference_type::{EntryReferenceSubType, ReferenceType},
    resolve::{origin::PlainResolveOrigin, parse::Request},
};

use crate::{
    endpoint::{Endpoint, EndpointOutput, EndpointOutputPaths, Endpoints},
    paths::initial_paths_in_root,
    project::Project,
};
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

#[turbo_tasks::value(transparent)]
pub struct AppEntrypoints(pub Vec<AppEntrypoint>);

#[turbo_tasks::value(transparent)]
pub struct ResolvedAppEntrypoints(pub Vec<ResolvedVc<AppEntrypoint>>);

#[turbo_tasks::value]
pub struct AppProject {
    pub project: ResolvedVc<Project>,
    pub apps: ResolvedVc<AppEntrypoints>,
}

#[turbo_tasks::value(transparent)]
pub struct OptionAppProject(Option<ResolvedVc<AppProject>>);

#[turbo_tasks::value_impl]
impl AppProject {
    #[turbo_tasks::function]
    pub fn new(project: ResolvedVc<Project>, apps: ResolvedVc<AppEntrypoints>) -> Vc<Self> {
        Self { project, apps }.cell()
    }

    #[turbo_tasks::function]
    pub fn apps(&self) -> Vc<AppEntrypoints> {
        *self.apps
    }

    #[turbo_tasks::function]
    pub fn project(&self) -> Vc<Project> {
        *self.project
    }

    #[turbo_tasks::function]
    pub async fn app_runtime_entries(self: Vc<Self>) -> Result<Vc<EvaluatableAssets>> {
        let project = self.project();
        match &*project.platform().await? {
            Platform::Node => Ok(EvaluatableAssets::empty()),
            Platform::Web => {
                let watch = project.await?.watch.enable;
                Ok(get_client_runtime_entries(
                    project.project_path().owned().await?,
                    project.mode(),
                    project.config(),
                    project.execution_context(),
                    project.pack_path().owned().await?,
                    Vc::cell(watch),
                    project.client_hmr_enabled(),
                )
                .resolve_entries(Vc::upcast(self.app_module_context())))
            }
        }
    }

    #[turbo_tasks::function]
    pub async fn app_module_context(self: Vc<Self>) -> Result<Vc<ModuleAssetContext>> {
        let project = self.project();
        let platform = &*project.platform().await?;

        let layer = match platform {
            Platform::Node => {
                Layer::new_with_user_friendly_name(rcstr!("server"), rcstr!("Nodejs"))
            }
            Platform::Web => {
                Layer::new_with_user_friendly_name(rcstr!("client"), rcstr!("Browser"))
            }
        };

        // Build transition options, registering "server-reference" when configured
        let mut named_transitions: FxHashMap<
            RcStr,
            ResolvedVc<Box<dyn turbopack::transition::Transition>>,
        > = FxHashMap::default();
        let server_config = project.config().server().await?;
        if server_config.function.is_some() {
            let transition = project.server_reference_transition().to_resolved().await?;
            named_transitions.insert(rcstr!("server-reference"), ResolvedVc::upcast(transition));
        }

        let transition_options = TransitionOptions {
            named_transitions,
            transition_rules: if matches!(&*project.platform().await?, Platform::Web) {
                pack_core::module_reference::rules(
                    project.project_path().owned().await?,
                    project.config(),
                )
                .await?
            } else {
                Vec::new()
            },
            ..Default::default()
        }
        .cell();

        Ok(ModuleAssetContext::new(
            transition_options,
            project.compile_time_info_for_platform(),
            self.app_module_options_context(),
            self.app_resolve_options_context(),
            layer,
        ))
    }

    #[turbo_tasks::function]
    async fn app_module_options_context(self: Vc<Self>) -> Result<Vc<ModuleOptionsContext>> {
        let project = self.project();
        match &*project.platform().await? {
            Platform::Node => Ok(get_server_module_options_context(
                project.project_path().owned().await?,
                project.execution_context(),
                project.server_compile_time_info().environment(),
                project.mode(),
                project.config(),
            )),
            Platform::Web => Ok(get_client_module_options_context(
                project.project_path().owned().await?,
                project.execution_context(),
                project.client_compile_time_info().environment(),
                project.mode(),
                project.config(),
                Vc::cell(project.await?.watch.enable),
                project.pack_path().owned().await?,
            )),
        }
    }

    #[turbo_tasks::function]
    async fn app_resolve_options_context(self: Vc<Self>) -> Result<Vc<ResolveOptionsContext>> {
        let project = self.project();
        match &*project.platform().await? {
            Platform::Node => Ok(get_server_resolve_options_context(
                project.project_path().owned().await?,
                project.mode(),
                project.config(),
                project.config().externals_config(),
                project.execution_context(),
                project.pack_path().owned().await?,
            )),
            Platform::Web => Ok(get_client_resolve_options_context(
                project.project_path().owned().await?,
                project.mode(),
                project.config(),
                project.execution_context(),
                project.pack_path().owned().await?,
            )),
        }
    }

    #[turbo_tasks::function]
    pub async fn resolved_entrypoints(self: Vc<Self>) -> Result<Vc<ResolvedAppEntrypoints>> {
        let this = self.await?;
        let project = this.project;
        let entrypoints = this
            .apps
            .await?
            .iter()
            .map(|entrypoint| async move {
                AppEntrypoint {
                    project,
                    name: entrypoint.name.clone(),
                    import: entrypoint.import.clone(),
                }
                .resolved_cell()
            })
            .join()
            .await;

        Ok(ResolvedAppEntrypoints(entrypoints).cell())
    }

    #[turbo_tasks::function]
    pub async fn get_app_endpoints(self: Vc<Self>) -> Result<Vc<Endpoints>> {
        let app_project = self.to_resolved().await?;
        let this = self.await?;
        let project = this.project;
        let entrypoints = self.resolved_entrypoints().await?.to_vec();

        let endpoints = entrypoints
            .iter()
            .map(|entrypoint| async move {
                let endpoint: Vc<Box<dyn Endpoint>> = Vc::upcast(
                    AppEndpoint {
                        app_project,
                        project,
                        entrypoints: vec![*entrypoint],
                    }
                    .cell(),
                );
                endpoint.to_resolved().await
            })
            .try_join()
            .await?;

        Ok(Endpoints(endpoints).cell())
    }
}

#[turbo_tasks::value]
pub struct AppEntrypoint {
    pub project: ResolvedVc<Project>,
    pub name: RcStr,
    pub import: RcStr,
}

#[turbo_tasks::value_impl]
impl AppEntrypoint {
    #[turbo_tasks::function]
    fn project(&self) -> Vc<Project> {
        *self.project
    }

    #[turbo_tasks::function]
    pub async fn app_entry_modules(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Modules>> {
        let this = self.await?;

        // Handle import path: convert absolute path to relative, keep relative path as-is
        let relative_import =
            convert_to_project_relative(&this.import, &self.project().project_path().await?.path)?;

        let entry_request = Request::relative(
            relative_import.into(),
            Default::default(),
            Default::default(),
            false,
        );

        let origin = PlainResolveOrigin::new(
            asset_context,
            self.project().project_path().await?.join("_")?,
        )
        .await?;
        let resolve_options = origin.resolve_options();
        let asset_context = origin.asset_context();
        let origin_path = origin.origin_path();

        let ty = ReferenceType::Entry(EntryReferenceSubType::default());

        Ok(Vc::cell(
            asset_context
                .resolve_asset(origin_path, entry_request, resolve_options, ty)
                .await?
                .primary_modules()
                .await?
                .into_vec(),
        ))
    }

    #[turbo_tasks::function]
    pub async fn entry_evaluatable_assets(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
        runtime_entries: Vc<EvaluatableAssets>,
    ) -> Result<Vc<EvaluatableAssets>> {
        let (runtime_entries, modules) = futures::future::try_join(
            runtime_entries.into_future(),
            self.app_entry_modules(asset_context).into_future(),
        )
        .await?;

        let mut all_runtime_entries = Vec::with_capacity(modules.len() + runtime_entries.len());

        all_runtime_entries.extend(runtime_entries.iter().map(|e| **e));

        for &module in &modules {
            if let Some(entry) = ResolvedVc::try_downcast::<Box<dyn EvaluatableAsset>>(module) {
                all_runtime_entries.push(*entry);
            } else {
                bail!(
                    "runtime reference resolved to an asset ({}) that cannot be evaluated",
                    module.ident().to_string().await?
                );
            }
        }

        Ok(EvaluatableAssets::many(all_runtime_entries))
    }

    #[turbo_tasks::function]
    pub async fn module_graph_for_entry(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
        runtime_entries: Vc<EvaluatableAssets>,
    ) -> Result<Vc<ModuleGraph>> {
        let project = self.project();

        // Mixed projects share the graph across targets. Each endpoint still
        // chunks only its own entry and subscribes to its own output assets.
        if project.config().server().await?.has_output() {
            return Ok(*project.whole_app_module_graphs().await?.full);
        }
        Ok(project.module_graph_for_modules(
            self.entry_evaluatable_assets(asset_context, runtime_entries),
        ))
    }

    #[turbo_tasks::function]
    async fn client_chunk_group(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
        runtime_entries: Vc<EvaluatableAssets>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        async move {
            let this = self.await?;

            let project = self.project();

            let module_graph = self.module_graph_for_entry(asset_context, runtime_entries);

            let query = format!("?name={}", this.name);

            let app_chunk_group = project
                .client_chunking_context()
                .evaluated_chunk_group_assets(
                    AssetIdent::from_path(
                        project.project_path().await?.join(this.import.as_str())?,
                    )
                    .with_query(query.into())
                    .into_vc(),
                    ChunkGroupKey::Entry(
                        self.entry_evaluatable_assets(asset_context, runtime_entries)
                            .await?
                            .iter()
                            .map(|m| ResolvedVc::upcast(*m))
                            .collect(),
                    ),
                    module_graph,
                    OutputAssets::empty(),
                    AvailabilityInfo::root(),
                );

            Ok(app_chunk_group)
        }
        .instrument(tracing::trace_span!("app chunk rendering"))
        .await
    }

    #[turbo_tasks::function]
    async fn server_chunk_group(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
        runtime_entries: Vc<EvaluatableAssets>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        async move {
            let this = self.await?;

            let project = self.project();

            let module_graph = self.module_graph_for_entry(asset_context, runtime_entries);

            let name = if this.name.ends_with(".js") {
                this.name.as_str()
            } else {
                &format!("{}.js", this.name)
            };

            let app_chunk_group = project
                .server_chunking_context()
                .entry_chunk_group(
                    project.dist_root().owned().await?.join(name)?,
                    ChunkGroupKey::Entry(
                        self.entry_evaluatable_assets(asset_context, runtime_entries)
                            .await?
                            .iter()
                            .map(|m| ResolvedVc::upcast(*m))
                            .collect(),
                    ),
                    module_graph,
                    OutputAssets::empty(),
                    OutputAssets::empty(),
                    AvailabilityInfo::root(),
                )
                .await?;

            Ok(OutputAssetsWithReferenced {
                assets: ResolvedVc::cell(vec![app_chunk_group.asset]),
                referenced_assets: ResolvedVc::cell(vec![]),
                references: ResolvedVc::cell(vec![]),
            }
            .cell())
        }
        .instrument(tracing::trace_span!("app chunk rendering"))
        .await
    }

    #[turbo_tasks::function]
    pub async fn output_assets_for_entry(
        self: Vc<Self>,
        asset_context: Vc<Box<dyn AssetContext>>,
        runtime_entries: Vc<EvaluatableAssets>,
    ) -> Result<Vc<OutputAssets>> {
        let chunk_group_assets = match &*self.project().platform().await? {
            Platform::Node => {
                *self
                    .server_chunk_group(asset_context, runtime_entries)
                    .await?
                    .assets
            }
            Platform::Web => {
                let assets = *self
                    .client_chunk_group(asset_context, runtime_entries)
                    .await?
                    .assets;
                let project = self.project();
                let config = project.config();
                if config.optimization().await?.merge_entry_chunks == Some(true)
                    && matches!(*project.mode().await?, Mode::Production)
                    && config.entry_root_export().await?.is_none()
                    && let Some(app) = *project.app_project().await?
                {
                    entry_chunks::merge_entry_chunks(*app, assets)
                } else {
                    assets
                }
            }
        };
        Ok(chunk_group_assets)
    }
}

#[turbo_tasks::value]
pub struct AppEndpoint {
    app_project: ResolvedVc<AppProject>,
    project: ResolvedVc<Project>,
    pub entrypoints: Vec<ResolvedVc<AppEntrypoint>>,
}

impl AppEndpoint {
    fn entry_output_assets(&self) -> Vc<OutputAssets> {
        let asset_context = self.app_project.app_module_context();
        let runtime_entries = self.app_project.app_runtime_entries();
        let mut vcs = self
            .entrypoints
            .iter()
            .map(|e| e.output_assets_for_entry(Vc::upcast(asset_context), runtime_entries))
            .collect::<Vec<_>>();
        // Copy assets are project-level output. Include the shared task in every
        // endpoint so writing any endpoint independently preserves the historical
        // aggregated-endpoint behavior. The all-endpoints path deduplicates assets.
        vcs.push(self.project.copy_output_assets());
        OutputAssets::concat(vcs)
    }
}

#[turbo_tasks::value_impl]
impl AppEndpoint {
    #[turbo_tasks::function]
    pub fn project(&self) -> Vc<Project> {
        *self.project
    }
}

#[turbo_tasks::value_impl]
impl Endpoint for AppEndpoint {
    #[turbo_tasks::function]
    async fn entries(self: Vc<Self>) -> Result<Vc<GraphEntries>> {
        let this = self.await?;
        let asset_context = this.app_project.app_module_context();
        let runtime_entries = this.app_project.app_runtime_entries();

        let entries = this
            .entrypoints
            .iter()
            .map(|e| async {
                let entry_modules = e
                    .entry_evaluatable_assets(Vc::upcast(asset_context), runtime_entries)
                    .await?
                    .iter()
                    .copied()
                    .map(ResolvedVc::upcast)
                    .collect();

                Ok(ChunkGroupEntry::Entry {
                    modules: entry_modules,
                    heuristics: EntryHeuristics::default(),
                })
            })
            .try_join()
            .await?;

        Ok(GraphEntries::from_chunk_groups(entries).cell())
    }

    #[turbo_tasks::function]
    async fn output(self: Vc<Self>) -> Result<Vc<EndpointOutput>> {
        async move {
            let this = self.await?;
            let client_output_assets = this.entry_output_assets();

            // Build server functions as Node.js if configured
            let server_config = this.project.config().server().await?;
            let server_output = if server_config.has_output() {
                Some(this.app_project.server_output_assets())
            } else {
                None
            };

            let dist_root_vc = this.project.dist_root();
            let (client_paths, server_output) = futures::future::try_join(
                async {
                    Ok::<_, anyhow::Error>(
                        initial_paths_in_root(client_output_assets, dist_root_vc)
                            .await?
                            .iter()
                            .cloned()
                            .collect(),
                    )
                },
                async {
                    match server_output {
                        Some(server_output) => {
                            // Drive server chunking concurrently with client path discovery.
                            server_output.await?;
                            Ok(Some(server_output))
                        }
                        None => Ok(None),
                    }
                },
            )
            .await?;
            let dist_root = dist_root_vc.await?;

            let written_endpoint = EndpointOutputPaths::NodeJs {
                server_entry_path: dist_root.path.clone(),
                server_paths: vec![],
                client_paths,
            };

            let mut output_assets = client_output_assets;

            if let Some(server_output) = server_output {
                output_assets = output_assets.concatenate(server_output);
            }

            Ok(EndpointOutput {
                output_assets: output_assets.to_resolved().await?,
                output_paths: written_endpoint.resolved_cell(),
                project: this.project,
            }
            .cell())
        }
        .instrument(tracing::trace_span!("app_output"))
        .await
    }

    #[turbo_tasks::function]
    async fn server_changed(self: Vc<Self>) -> Result<Vc<Completion>> {
        let this = self.await?;
        let server_config = this.project.config().server().await?;
        if *this.project.platform().await? == Platform::Web && !server_config.has_output() {
            return Ok(Completion::new());
        }
        let EndpointOutput {
            output_assets,
            project,
            ..
        } = *self.output().await?;
        Ok(project.server_changed(*output_assets))
    }

    #[turbo_tasks::function]
    async fn client_changed(self: Vc<Self>) -> Result<Vc<Completion>> {
        let this = self.await?;
        if *this.project.platform().await? == Platform::Node {
            return Ok(Completion::new());
        }
        // Use the entry roots directly so revalidating server assets in a
        // mixed graph does not wake the client's change subscription.
        Ok(this.project.client_changed(this.entry_output_assets()))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct ServerEntryModules {
    name: RcStr,
    modules: Vec<ResolvedVc<Box<dyn Module>>>,
    preserve_entry_name: bool,
}

#[turbo_tasks::value]
pub(super) struct ServerEntries {
    entries: Vec<ServerEntryModules>,
}

fn entry_group(modules: &[ResolvedVc<Box<dyn Module>>]) -> ChunkGroupEntry {
    ChunkGroupEntry::Entry {
        modules: modules.to_vec(),
        heuristics: EntryHeuristics::default(),
    }
}

impl ServerEntries {
    pub(super) fn graph_entries(&self) -> GraphEntries {
        GraphEntries::from_chunk_groups(
            self.entries
                .iter()
                .map(|e| entry_group(&e.modules))
                .collect(),
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct SharedServerGroup {
    entries: Vec<usize>,
    modules: Vec<ResolvedVc<Box<dyn Module>>>,
}

#[turbo_tasks::value]
pub(super) struct ServerPlan {
    entries: Vec<ServerEntryModules>,
    shared: Vec<SharedServerGroup>,
    has_additional_roots: bool,
}

impl ServerPlan {
    pub(super) fn additional_entries(&self) -> GraphEntries {
        // Explicit entries are already in the base graph. Register only the
        // new combined primary group and any groups shared by named entries.
        let mut groups = Vec::new();
        if self.has_additional_roots {
            groups.push(entry_group(&self.entries[0].modules));
        }
        groups.extend(self.shared.iter().map(|group| entry_group(&group.modules)));
        GraphEntries::from_chunk_groups(groups)
    }
}

#[turbo_tasks::value_impl]
impl Project {
    #[turbo_tasks::function]
    async fn server_reference_transition(self: Vc<Self>) -> Result<Vc<ServerReferenceTransition>> {
        let project_path = self.project_path().owned().await?;
        let compile_time_info = self.server_compile_time_info();
        let module_options = get_server_module_options_context(
            project_path.clone(),
            self.execution_context(),
            compile_time_info.environment(),
            self.mode(),
            self.config(),
        );
        let resolve_options = get_server_resolve_options_context(
            project_path,
            self.mode(),
            self.config(),
            self.config().server_externals_config(),
            self.execution_context(),
            self.pack_path().owned().await?,
        );
        Ok(ServerReferenceTransition::new(
            compile_time_info,
            module_options,
            resolve_options,
        ))
    }

    /// Resolve explicit server roots before graph construction. This must not
    /// depend on the graph or on the discovered server functions.
    #[turbo_tasks::function]
    pub(super) async fn server_entries(self: Vc<Self>) -> Result<Vc<ServerEntries>> {
        let config = self.config().server().await?;
        let mut specs = Vec::new();
        match &config.entry {
            Some(ServerEntry::Import(import)) => specs.push((rcstr!("index"), import, false)),
            Some(ServerEntry::Entries(entries)) => {
                let mut names = FxHashSet::default();
                for entry in entries {
                    if !names.insert(&entry.name) {
                        bail!("duplicate server entry name `{}`", entry.name);
                    }
                    specs.push((entry.name.clone(), &entry.import, true));
                }
            }
            None => return Ok(ServerEntries { entries: vec![] }.cell()),
        }

        let project_path = self.project_path().owned().await?;
        let origin = PlainResolveOrigin::new(
            Vc::upcast(self.server_reference_transition().server_context()),
            project_path.join("_")?,
        )
        .await?;
        let entries = specs
            .into_iter()
            .map(async |(name, import, preserve_entry_name)| {
                let relative_import = convert_to_project_relative(import, &project_path.path)?;
                let request = Request::relative(
                    relative_import.into(),
                    Default::default(),
                    Default::default(),
                    false,
                );
                let ty = ReferenceType::Entry(EntryReferenceSubType::default());
                let modules = origin
                    .asset_context()
                    .resolve_asset(origin.origin_path(), request, origin.resolve_options(), ty)
                    .await?
                    .primary_modules()
                    .await?
                    .iter()
                    .copied()
                    .filter(|m| ResolvedVc::try_downcast::<Box<dyn EvaluatableAsset>>(*m).is_some())
                    .collect::<Vec<_>>();
                if modules.is_empty() {
                    bail!("server entry `{name}` did not resolve to an evaluatable module");
                }
                Ok(ServerEntryModules {
                    name,
                    modules,
                    preserve_entry_name,
                })
            })
            .try_join()
            .await?;
        Ok(ServerEntries { entries }.cell())
    }

    /// Plan server groups from the base graph. The additional roots extend
    /// that graph through VisitedModules, reusing the existing server nodes.
    #[turbo_tasks::function]
    pub(super) async fn server_plan(
        self: Vc<Self>,
        base: ResolvedVc<ModuleGraph>,
    ) -> Result<Vc<ServerPlan>> {
        let server = self.config().server().await?;
        let mut entries = if server.has_explicit_entries() {
            self.server_entries().await?.entries.clone()
        } else {
            Vec::new()
        };
        // Only explicit entry modules must stay in their own wrappers. A
        // discovered function can be evaluated by the primary entry and
        // still share its implementation with other named entries.
        let explicit_roots = (entries.len() > 1).then(|| {
            entries
                .iter()
                .flat_map(|entry| entry.modules.iter().copied())
                .collect::<FxHashSet<_>>()
        });
        let mut has_additional_roots = false;
        if server.function.is_some() {
            let mut functions = turbo_tasks::FxIndexSet::default();
            for module in base.await?.iter_nodes() {
                if let Some(marker) = ResolvedVc::try_downcast_type::<ServerReferenceModule>(module)
                    && let Some(server) = ResolvedVc::try_sidecast::<Box<dyn EvaluatableAsset>>(
                        marker.await?.server_module,
                    )
                {
                    functions.insert(ResolvedVc::upcast::<Box<dyn Module>>(server));
                }
            }
            // A "use server" file can itself be the explicit runtime entry.
            if let Some(primary) = entries.first() {
                for module in &primary.modules {
                    functions.swap_remove(module);
                }
            }
            if !functions.is_empty() {
                // Register functions before running the first explicit entry.
                // Stable ordering keeps chunk hashes independent of traversal order.
                let mut functions = functions
                    .into_iter()
                    .map(|module| async move { Ok((module.ident().to_string().await?, module)) })
                    .try_join()
                    .await?;
                functions.sort_by(|a, b| a.0.cmp(&b.0));
                if entries.is_empty() {
                    entries.push(ServerEntryModules {
                        name: rcstr!("index"),
                        modules: Vec::new(),
                        preserve_entry_name: false,
                    });
                }
                let primary = &mut entries[0].modules;
                primary.splice(..0, functions.into_iter().map(|(_, m)| m));
                has_additional_roots = true;
            }
        }

        let shared = if let Some(roots) = explicit_roots {
            shared_server_groups(&*base.await?, &entries, &roots)?
        } else {
            Vec::new()
        };
        Ok(ServerPlan {
            entries,
            shared,
            has_additional_roots,
        }
        .cell())
    }
}

fn shared_server_groups(
    graph: &ModuleGraph,
    entries: &[ServerEntryModules],
    explicit_roots: &FxHashSet<ResolvedVc<Box<dyn Module>>>,
) -> Result<Vec<SharedServerGroup>> {
    let mut module_usage = FxHashMap::default();
    for (entry_index, entry) in entries.iter().enumerate() {
        graph.traverse_nodes_dfs(
            entry.modules.iter().copied(),
            &mut module_usage,
            |module, usage| {
                usage
                    .entry(module)
                    .or_insert_with(Vec::new)
                    .push(entry_index);
                Ok(GraphTraversalAction::Continue)
            },
            |_, _| Ok(()),
        )?;
    }

    let mut groups = FxHashMap::default();
    for (module, indices) in module_usage {
        if indices.len() > 1
            && !explicit_roots.contains(&module)
            && ResolvedVc::try_sidecast::<Box<dyn ChunkableModule>>(module).is_some()
        {
            groups.entry(indices).or_insert_with(Vec::new).push(module);
        }
    }

    // Wider groups first so narrower groups can depend on their chunks.
    let mut shared = groups
        .into_iter()
        .map(|(entries, modules)| SharedServerGroup { entries, modules })
        .collect::<Vec<_>>();
    shared.sort_by(|a, b| {
        b.entries
            .len()
            .cmp(&a.entries.len())
            .then_with(|| a.entries.cmp(&b.entries))
    });
    Ok(shared)
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub(crate) struct ServerBuildEntry {
    pub name: RcStr,
    pub modules: Vec<ResolvedVc<Box<dyn Module>>>,
    pub assets: ResolvedVc<OutputAssets>,
}

#[turbo_tasks::value]
pub(crate) struct ServerBuild {
    pub entries: Vec<ServerBuildEntry>,
}

#[turbo_tasks::value_impl]
impl AppProject {
    #[turbo_tasks::function]
    async fn server_output_assets(self: Vc<Self>) -> Result<Vc<OutputAssets>> {
        let output = OutputAssets::concat(
            self.server_build()
                .await?
                .entries
                .iter()
                .map(|entry| *entry.assets)
                .collect(),
        );
        // Start the server wrappers while the client computes its initial
        // paths. All app endpoints reuse this task and the emitter reads
        // the same memoized content.
        output
            .await?
            .iter()
            .map(|asset| asset.content().into_future())
            .try_join()
            .await?;
        Ok(output)
    }

    /// Emit the planned groups with the same final graph as the client.
    #[turbo_tasks::function]
    pub(crate) async fn server_build(self: Vc<Self>) -> Result<Vc<ServerBuild>> {
        let project = self.project();
        let server_chunking_context = project.server_fn_chunking_context();
        let graphs = project.whole_app_module_graphs().await?;
        let plan = project.server_plan(*graphs.base).await?;
        let server_module_graph = *graphs.full;
        let project_path = project.project_path().owned().await?;

        let mut entry_availability = AvailabilityInfo::root();
        let mut shared_assets_by_entry = vec![Vec::<Vc<OutputAssets>>::new(); plan.entries.len()];
        for group in &plan.shared {
            let entry_indices = &group.entries;
            let shared_name: RcStr = if entry_indices.len() == plan.entries.len() {
                rcstr!("server-shared")
            } else {
                format!(
                    "server-shared-{}",
                    entry_indices
                        .iter()
                        .map(usize::to_string)
                        .collect::<Vec<_>>()
                        .join("-")
                )
                .into()
            };
            let shared_ident =
                AssetIdent::from_path(project_path.join(&format!("{shared_name}.js"))?)
                    .with_query(format!("?name={shared_name}").into())
                    .into_vc();
            let shared_group = server_chunking_context
                .chunk_group(
                    shared_ident,
                    vec![ChunkGroupKey::Entry(group.modules.clone())].into(),
                    server_module_graph,
                    entry_availability,
                )
                .await?;
            entry_availability = shared_group.availability_info;
            for &entry_index in entry_indices {
                shared_assets_by_entry[entry_index].push(*shared_group.assets);
            }
        }

        let entries = plan
            .entries
            .iter()
            .enumerate()
            .map(|(entry_index, entry)| {
                let project_path = project_path.clone();
                let ServerEntryModules {
                    name,
                    modules,
                    preserve_entry_name,
                } = entry;
                let shared_assets =
                    OutputAssets::concat(shared_assets_by_entry[entry_index].clone());
                async move {
                    let chunk_query = if *preserve_entry_name {
                        format!("?name={name}&preserveEntryName=1")
                    } else {
                        format!("?name={name}")
                    };
                    let ident = AssetIdent::from_path(project_path.join(&format!("{name}.js"))?)
                        .with_query(chunk_query.into())
                        .into_vc();
                    let chunk_group_result = server_chunking_context
                        .evaluated_chunk_group(
                            ident,
                            ChunkGroupKey::Entry(modules.clone()),
                            server_module_graph,
                            shared_assets,
                            entry_availability,
                        )
                        .await?;
                    Ok(ServerBuildEntry {
                        name: name.clone(),
                        modules: modules.clone(),
                        assets: chunk_group_result.assets,
                    })
                }
            })
            .try_join()
            .await?;

        Ok(ServerBuild { entries }.cell())
    }
}
