use std::collections::BTreeSet;

use anyhow::Result;
use bincode::{Decode, Encode};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc};
use turbo_tasks_env::EnvMap;
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack::{
    condition::ContextCondition,
    evaluate_context::{config_tracing_module_context, node_evaluate_asset_context},
    module_options::{
        CssOptionsContext, EcmascriptOptionsContext, JsxTransformOptions, ModuleOptionsContext,
        ModuleRule, TypescriptTransformOptions, side_effect_free_packages_glob,
    },
};
use turbopack_browser::{BrowserChunkingContext, CurrentChunkMethod};
use turbopack_core::{
    asset::AssetContent,
    chunk::{
        ChunkingConfig, ChunkingContext, ContentHashing, SourceMapSourceType, UnusedReferences,
        chunk_id_strategy::ModuleIdStrategy,
    },
    compile_time_info::{
        CompileTimeDefineValue, CompileTimeInfo, DefinableNameSegment, FreeVarReference,
        FreeVarReferences,
    },
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment},
    ident::Layer,
    module_graph::binding_usage_info::OptionBindingUsageInfo,
    resolve::options::{ImportMap, ImportMapping},
    source_map::{OptionSourceMapType, SourceMapGenerationOptions},
    virtual_source::VirtualSource,
};
use turbopack_css::chunk::CssChunkType;
use turbopack_ecmascript::{
    TypeofWindow,
    chunk::EcmascriptChunkType,
    runtime_functions::TURBOPACK_MODULE,
    transform::{PresetEnvConfig, ReactCompilerTarget},
};
use turbopack_ecmascript_runtime::{RuntimeType, chunk_update_listeners_global_name};
use turbopack_node::{
    execution_context::ExecutionContext,
    transforms::postcss::{PostCssConfigLocation, PostCssTransform, PostCssTransformOptions},
};
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

use crate::{
    client::{
        import_map::{get_client_fallback_import_map, get_client_import_map},
        runtime_entry::RuntimeEntries,
    },
    config::{Config, CssChunkingConfig, OptionCompressOptions, ProviderConfig},
    embed_js::embed_file_path,
    import_map::get_postcss_package_mapping,
    mode::Mode,
    shared::{
        contexts::{defines, free_vars},
        resolve::externals_plugin::ExternalsPlugin,
        transforms::{
            css_modules::get_auto_css_modules_rule,
            default_export_namer::get_default_export_namer_rule,
            emotion::get_emotion_transform_rule, jsx_dev_filename::get_jsx_dev_filename_rule,
            jsx_import_preserver::get_jsx_import_preserver_rule,
            remove_console::get_remove_console_transform_rule,
            styled_components::get_styled_components_transform_rule,
            styled_jsx::get_styled_jsx_transform_rule,
            swc_ecma_transform_plugins::get_swc_ecma_transform_plugin_rule,
            type_only_import::get_type_only_import_rule,
            webpack_public_path::get_webpack_public_path_transform_rule,
        },
        webpack_rules::{WebpackLoaderBuiltinCondition, webpack_loader_options},
    },
    transform_options::{
        get_decorators_transform_options, get_jsx_transform_options,
        get_typescript_transform_options,
    },
    util::{
        foreign_code_context_condition, internal_assets_conditions, minify_emit_options,
        module_styles_rule_condition,
    },
};

use super::{
    react_refresh::assert_can_resolve_react_refresh, runtime_entry::RuntimeEntry,
    transforms::get_client_transforms_rules,
};

#[turbo_tasks::function]
fn postcss_import_map(package_mapping: ResolvedVc<ImportMapping>) -> Vc<ImportMap> {
    let mut import_map = ImportMap::default();
    import_map.insert_exact_alias(RcStr::from("@vercel/turbopack/postcss"), package_mapping);
    import_map.cell()
}

#[turbo_tasks::function]
pub async fn get_client_compile_time_info(
    browserslist_query: RcStr,
    define_env: Vc<EnvMap>,
    mode: Vc<Mode>,
    provider_config: Vc<ProviderConfig>,
    import_meta_env_base_url: RcStr,
    hmr_enabled: Vc<bool>,
) -> Result<Vc<CompileTimeInfo>> {
    let mode = mode.await?;
    let hmr_enabled = *hmr_enabled.await?;
    let mut define_env = (*define_env.await?).clone();
    define_env.extend([(
        "process.env.NODE_ENV".into(),
        serde_json::to_string(mode.node_env()).unwrap().into(),
    )]);
    let define_env = Vc::cell(define_env);
    let mut free_vars = (*free_vars(define_env, provider_config).await?).clone();
    if hmr_enabled {
        free_vars.insert(
            vec![DefinableNameSegment::Name(rcstr!("module"))],
            FreeVarReference::from(TURBOPACK_MODULE),
        );
    } else {
        // Keep the documented `if (module.hot)` guard safe without changing
        // unrelated CommonJS expressions such as `module.exports`.
        free_vars.insert(
            vec![
                DefinableNameSegment::Name(rcstr!("module")),
                DefinableNameSegment::Name(rcstr!("hot")),
            ],
            FreeVarReference::Value(CompileTimeDefineValue::Undefined),
        );
    }
    let environment = BrowserEnvironment {
        dom: true,
        web_worker: true,
        service_worker: true,
        browserslist_query: browserslist_query.to_owned(),
    }
    .resolved_cell();

    CompileTimeInfo::builder(
        Environment::new(ExecutionEnvironment::Browser(environment))
            .to_resolved()
            .await?,
    )
    .defines(defines(define_env).to_resolved().await?)
    .free_var_references(FreeVarReferences(free_vars).resolved_cell())
    .import_meta_env_base_url(import_meta_env_base_url)
    .hot_module_replacement_enabled(hmr_enabled)
    .cell()
    .await
}

#[turbo_tasks::function]
pub async fn get_client_runtime_entries(
    project_root: FileSystemPath,
    mode: Vc<Mode>,
    config: Vc<Config>,
    execution_context: Vc<ExecutionContext>,
    pack_path: FileSystemPath,
    watch: Vc<bool>,
    hot: Vc<bool>,
) -> Result<Vc<RuntimeEntries>> {
    let mut runtime_entries = vec![];
    let resolve_options_context = get_client_resolve_options_context(
        project_root.clone(),
        mode,
        config,
        execution_context,
        pack_path,
    );

    let is_development = mode.await?.is_development();
    let watch = *watch.await?;
    let hot = *hot.await?;

    if is_development && watch && hot {
        let enable_react_refresh =
            assert_can_resolve_react_refresh(project_root.clone(), resolve_options_context)
                .await?
                .as_request();

        // It's important that React Refresh come before the regular bootstrap file,
        // because the bootstrap contains JSX which requires Refresh's global
        // functions to be available.
        if let Some(request) = enable_react_refresh {
            runtime_entries.push(
                RuntimeEntry::Request(request.to_resolved().await?, project_root.join("_")?)
                    .resolved_cell(),
            )
        };
    }

    if is_development && watch && hot {
        #[cfg(all(target_family = "wasm", target_os = "unknown"))]
        let (hmr_bootstrap_path, hmr_client_path) = (
            rcstr!("hmr/bootstrap-messageport.ts"),
            "./client-messageport",
        );
        #[cfg(not(all(target_family = "wasm", target_os = "unknown")))]
        let (hmr_bootstrap_path, hmr_client_path) = (rcstr!("hmr/bootstrap.ts"), "./client");

        let chunk_loading_global = config
            .client_chunk_loading_global(project_root.clone())
            .await?;
        let chunk_update_listeners_global = chunk_update_listeners_global_name(
            chunk_loading_global
                .as_ref()
                .map_or("TURBOPACK", RcStr::as_str),
        );
        let init_hmr_args = serde_json::to_string(&chunk_update_listeners_global)?;
        #[cfg(not(all(target_family = "wasm", target_os = "unknown")))]
        let init_hmr_args = {
            let browser_to_terminal = config
                .dev_server()
                .await?
                .browser_to_terminal
                .unwrap_or_default();
            format!(
                "{init_hmr_args}, {}",
                serde_json::to_string(&browser_to_terminal)?
            )
        };
        let hmr_bootstrap = format!(
            "import {{ initHMR }} from {hmr_client_path:?};\n\ninitHMR({init_hmr_args});\n",
        );

        runtime_entries.push(
            RuntimeEntry::Source(ResolvedVc::upcast(
                VirtualSource::new(
                    embed_file_path(hmr_bootstrap_path).owned().await?,
                    AssetContent::file(FileContent::Content(File::from(hmr_bootstrap)).cell()),
                )
                .to_resolved()
                .await?,
            ))
            .resolved_cell(),
        );
    }

    Ok(Vc::cell(runtime_entries))
}

#[turbo_tasks::function]
pub async fn get_client_module_options_context(
    project_path: FileSystemPath,
    execution_context: ResolvedVc<ExecutionContext>,
    env: ResolvedVc<Environment>,
    mode: Vc<Mode>,
    config: Vc<Config>,
    watch: Vc<bool>,
    pack_path: FileSystemPath,
) -> Result<Vc<ModuleOptionsContext>> {
    let mode_ref = mode.await?;

    // resolve context
    let resolve_options_context = get_client_resolve_options_context(
        project_path.clone(),
        mode,
        config,
        *execution_context,
        pack_path.clone(),
    );

    let tsconfig = get_typescript_transform_options(project_path.clone())
        .to_resolved()
        .await?;
    let decorators_options = get_decorators_transform_options(project_path.clone());
    let enable_mdx_rs = *config.mdx().await?;
    let react_config = config.react().await?;
    let is_react_development = mode.await?.is_react_development();
    let hot = config.dev_server().await?.hot.unwrap_or_default();
    let enable_react_refresh = if *watch.await? && is_react_development && hot {
        assert_can_resolve_react_refresh(project_path.clone(), resolve_options_context)
            .await?
            .is_found()
    } else {
        false
    };
    let jsx_transform_options = get_jsx_transform_options(mode, config, enable_react_refresh)
        .to_resolved()
        .await?;

    let mut loader_conditions = BTreeSet::new();
    loader_conditions.insert(WebpackLoaderBuiltinCondition::Browser);
    loader_conditions.extend(mode.await?.webpack_loader_conditions());

    // A separate webpack rules will be applied to codes matching foreign_code_context_condition.
    // This allows to import codes from node_modules that requires webpack loaders, which dev
    // implicitly does by default.
    let mut foreign_conditions = loader_conditions.clone();
    foreign_conditions.insert(WebpackLoaderBuiltinCondition::Foreign);

    let foreign_enable_webpack_loaders =
        *webpack_loader_options(project_path.clone(), config, foreign_conditions).await?;

    // Now creates a webpack rules that applies to all codes.
    let enable_webpack_loaders =
        *webpack_loader_options(project_path.clone(), config, loader_conditions).await?;

    let module_fragments_enabled_for_user_code = *config
        .module_fragments_enabled_for_user_code(mode_ref.is_development())
        .await?;
    let module_fragments_enabled_for_foreign_code = *config
        .module_fragments_enabled_for_foreign_code(mode_ref.is_development())
        .await?;
    let target_browsers = env.runtime_versions();

    let source_map_generation_options = *config.source_map_generation_options().await?;
    let postcss_config_content = (*config.postcss_config_content().await?).clone();
    let postcss_package_mapping = get_postcss_package_mapping(config).to_resolved().await?;
    let postcss_transform_options = Some(PostCssTransformOptions {
        postcss_package: Some(postcss_package_mapping),
        config_location: PostCssConfigLocation::ProjectPathOrLocalPath,
        config_content: postcss_config_content,
        ..Default::default()
    });

    let postcss_foreign_transform_options =
        postcss_transform_options
            .as_ref()
            .map(|postcss_transform_options| PostCssTransformOptions {
                // For node_modules we don't want to resolve postcss config relative to the file being
                // compiled, instead it only uses the project root postcss config.
                config_location: PostCssConfigLocation::ProjectPath,
                ..postcss_transform_options.clone()
            });

    let postcss_import_map = postcss_import_map(*postcss_package_mapping);
    let create_inline_postcss_transform = |options: &PostCssTransformOptions| {
        PostCssTransform::new(
            node_evaluate_asset_context(
                *execution_context,
                Some(postcss_import_map),
                None,
                Layer::new(rcstr!("webpack_loaders")),
                cfg!(all(target_family = "wasm", target_os = "unknown")),
            ),
            config_tracing_module_context(*execution_context),
            *execution_context,
            options.config_location,
            options.config_content.clone(),
            source_map_generation_options.should_generate_any_source_maps(),
        )
    };

    let inline_postcss_transform = if let Some(options) = postcss_transform_options.as_ref() {
        Some(ResolvedVc::upcast(
            create_inline_postcss_transform(options)
                .to_resolved()
                .await?,
        ))
    } else {
        None
    };
    let inline_foreign_postcss_transform =
        if let Some(options) = postcss_foreign_transform_options.as_ref() {
            Some(ResolvedVc::upcast(
                create_inline_postcss_transform(options)
                    .to_resolved()
                    .await?,
            ))
        } else {
            None
        };

    let mut client_rules =
        get_client_transforms_rules(config, false, inline_postcss_transform).await?;
    let mut foreign_client_rules =
        get_client_transforms_rules(config, true, inline_foreign_postcss_transform).await?;

    // TypeScript import elision runs before the React transform. Preserve the React
    // binding needed by classic JSX (including per-file @jsxRuntime directives) and
    // JSX directives attached to imports that TypeScript may remove.
    let classic_jsx_runtime = react_config
        .runtime
        .as_ref()
        .is_some_and(|runtime| runtime.as_str() == "classic");
    let jsx_import_preserver_rule = get_jsx_import_preserver_rule(classic_jsx_runtime);
    client_rules.push(jsx_import_preserver_rule.clone());
    foreign_client_rules.push(jsx_import_preserver_rule);

    client_rules.push(get_type_only_import_rule(enable_mdx_rs.is_some()));
    foreign_client_rules.push(get_type_only_import_rule(enable_mdx_rs.is_some()));

    // Ignore .d.ts files - they are TypeScript declaration files and should not be bundled
    let ignore_dts_rule = ModuleRule::new(
        turbopack::module_options::RuleCondition::ResourcePathEndsWith(".d.ts".to_string()),
        vec![turbopack::module_options::ModuleRuleEffect::Ignore],
    );
    client_rules.push(ignore_dts_rule.clone());
    foreign_client_rules.push(ignore_dts_rule);

    let styles = config.styles().await?;
    if styles.auto_css_modules.unwrap_or(true) {
        client_rules.push(get_auto_css_modules_rule());
    }

    if enable_react_refresh {
        // This transformer just to solve the react-refresh not work for no named jsx function component.
        // Refer to: https://github.com/utooland/utoo/issues/2439
        client_rules.push(get_default_export_namer_rule());
    }

    if is_react_development && react_config.absolute_source_filename.unwrap_or(false) {
        client_rules.push(get_jsx_dev_filename_rule());
    }

    let additional_rules: Vec<ModuleRule> = vec![
        get_swc_ecma_transform_plugin_rule(config, project_path.clone()).await?,
        get_emotion_transform_rule(config).await?,
        get_styled_components_transform_rule(config).await?,
        get_styled_jsx_transform_rule(config, target_browsers).await?,
        get_remove_console_transform_rule(config).await?,
        Some(get_webpack_public_path_transform_rule()),
    ]
    .into_iter()
    .flatten()
    .collect();

    client_rules.extend(additional_rules);

    // Register "use server" directive transformer when server.function is configured
    let server_config = config.server().await?;
    if server_config.function.is_some() {
        use crate::server_reference::server_directive_transformer::ServerDirectiveTransformer;
        use crate::shared::transforms::{EcmascriptTransformStage, get_ecma_transform_rule};

        client_rules.push(get_ecma_transform_rule(
            Box::new(ServerDirectiveTransformer::new(
                rcstr!("server-reference"),
                rcstr!("@utoo/server-function/client"),
                Some(rcstr!("@utoo/server-function/server")),
                false,
            )),
            false,
            EcmascriptTransformStage::Preprocess,
        ));
    }

    let enable_postcss_transform = postcss_transform_options
        .map(|postcss_transform_options| postcss_transform_options.resolved_cell());
    let enable_foreign_postcss_transform = postcss_foreign_transform_options
        .map(|postcss_foreign_transform_options| postcss_foreign_transform_options.resolved_cell());
    let css_modules_pattern = styles
        .css_modules
        .as_ref()
        .and_then(|css_modules| css_modules.local_ident_pattern());
    let enable_rust_react_compiler = *config.rust_react_compiler().await?;
    let rust_react_compiler_target: ReactCompilerTarget =
        *config.rust_react_compiler_target().await?;

    let module_options_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
            enable_typeof_window_inlining: Some(TypeofWindow::Object),
            source_map_generation_options,
            import_externals: true,
            enable_typescript_transform: Some(
                TypescriptTransformOptions::default().resolved_cell(),
            ),
            cjs_tree_shaking: module_fragments_enabled_for_user_code,
            mangle_export_names: mode_ref.is_production() && !*config.no_mangling().await?,
            infer_module_side_effects: *config.infer_module_side_effects().await?,
            async_import_groups: Some(config.optimization().await?.async_import_groups()?),
            ignore_dynamic_requests: true,
            // Development only: dynamic import targets are compiled when the browser first
            // requests their manifest chunk (see `activate_lazy_chunk_operation`).
            lazy_compilation: mode_ref.is_development()
                && config
                    .dev_server()
                    .await?
                    .lazy_dynamic_imports
                    .unwrap_or_default(),
            ..Default::default()
        },
        css: CssOptionsContext {
            source_map_generation_options,
            module_css_condition: Some(module_styles_rule_condition()),
            module_css_debuggable_idents: mode_ref.is_development(),
            css_modules_pattern,
            ..Default::default()
        },
        environment: Some(env),
        execution_context: Some(execution_context),
        follow_reexports: true,
        module_fragments_enabled: module_fragments_enabled_for_user_code,
        enable_postcss_transform,
        side_effect_free_packages: Some(
            side_effect_free_packages_glob(config.optimize_package_imports())
                .to_resolved()
                .await?,
        ),
        keep_last_successful_parse: mode_ref.is_development(),
        ..Default::default()
    };

    // node_modules context
    let foreign_codes_options_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
            enable_typeof_window_inlining: None,
            enable_jsx: Some(jsx_transform_options),
            ..module_options_context.ecmascript
        },
        enable_webpack_loaders: foreign_enable_webpack_loaders,
        enable_postcss_transform: enable_foreign_postcss_transform,
        module_rules: foreign_client_rules,
        follow_reexports: true,
        module_fragments_enabled: module_fragments_enabled_for_foreign_code,
        ..module_options_context.clone()
    };

    let internal_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
            enable_jsx: Some(JsxTransformOptions::default().resolved_cell()),
            ..module_options_context.ecmascript.clone()
        },
        enable_postcss_transform: None,
        ..module_options_context.clone()
    };

    let refresh_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
            // Refresh inspects arbitrary exports, including cross-origin WindowProxy
            // objects. SWC's typeof helper reads `.constructor`, unlike native typeof.
            // Preserve the original runtime's safe probes without changing user targets.
            preset_env_config: if mode_ref.is_development() {
                Some(
                    PresetEnvConfig {
                        exclude: Some(vec![rcstr!("transform-typeof-symbol")]),
                        ..Default::default()
                    }
                    .resolved_cell(),
                )
            } else {
                internal_context.ecmascript.preset_env_config
            },
            ..internal_context.ecmascript.clone()
        },
        ..internal_context.clone()
    };

    let module_options_context = ModuleOptionsContext {
        // We don't need to resolve React Refresh for each module. Instead,
        // we try resolve it once at the root and pass down a context to all
        // the modules.
        ecmascript: EcmascriptOptionsContext {
            enable_jsx: Some(jsx_transform_options),
            enable_typescript_transform: Some(tsconfig),
            enable_decorators: Some(decorators_options.to_resolved().await?),
            enable_rust_react_compiler,
            rust_react_compiler_target,
            ..module_options_context.ecmascript.clone()
        },
        enable_webpack_loaders,
        enable_mdx_rs,
        rules: vec![
            (
                ContextCondition::InPath(embed_file_path(rcstr!("react-refresh")).owned().await?),
                refresh_context.resolved_cell(),
            ),
            (
                foreign_code_context_condition(config).await?,
                foreign_codes_options_context.resolved_cell(),
            ),
            (
                internal_assets_conditions().await?,
                internal_context.resolved_cell(),
            ),
        ],
        module_rules: client_rules,
        ..module_options_context
    }
    .cell();

    Ok(module_options_context)
}

#[turbo_tasks::function]
pub async fn get_client_resolve_options_context(
    project_path: FileSystemPath,
    mode: Vc<Mode>,
    config: Vc<Config>,
    execution_context: Vc<ExecutionContext>,
    pack_path: FileSystemPath,
) -> Result<Vc<ResolveOptionsContext>> {
    let client_import_map =
        get_client_import_map(project_path.clone(), config, execution_context, pack_path)
            .to_resolved()
            .await?;
    let enable_node_polyfill = *config.node_polyfill().await?;
    let client_fallback_import_map = get_client_fallback_import_map(enable_node_polyfill)
        .to_resolved()
        .await?;

    let external_config = *config.externals_config().to_resolved().await?;

    let externals_plugin = ExternalsPlugin::new(
        project_path.clone(),
        project_path.root().owned().await?,
        external_config,
        false,
    )
    .to_resolved()
    .await?;
    let mut custom_conditions = vec![mode.await?.condition().into()];
    if *config.webpack_condition().await? {
        custom_conditions.push(rcstr!("webpack"));
    }
    let resolve_options_context = ResolveOptionsContext {
        enable_node_modules: Some(project_path.root().owned().await?),
        server_relative_root: Some(project_path.clone()),
        custom_conditions,
        import_map: Some(client_import_map),
        fallback_import_map: Some(client_fallback_import_map),
        browser: true,
        module: true,
        before_resolve_plugins: vec![ResolvedVc::upcast(externals_plugin)],
        after_resolve_plugins: vec![ResolvedVc::upcast(externals_plugin)],
        ..Default::default()
    };

    // For node_modules: manually specify extensions to avoid parsing their tsconfig.json
    let foreign_resolve_options = ResolveOptionsContext {
        custom_extensions: Some(vec![
            rcstr!(".js"),
            rcstr!(".mjs"),
            rcstr!(".json"),
            rcstr!(".jsx"),
            rcstr!(".ts"),
            rcstr!(".tsx"),
        ]),
        ..resolve_options_context.clone()
    };

    let mut resolve_rules = Vec::with_capacity(2);
    if enable_node_polyfill {
        let node_polyfill_root = embed_file_path(rcstr!("node-polyfills/generated"))
            .owned()
            .await?;

        let node_polyfill_resolve_options = ResolveOptionsContext {
            enable_node_modules: Some(node_polyfill_root.parent()),
            ..foreign_resolve_options.clone()
        };

        // This rule must precede the generic node_modules rule so dependencies
        // resolve from the embedded generated/node_modules tree.
        resolve_rules.push((
            ContextCondition::InPath(node_polyfill_root),
            node_polyfill_resolve_options.resolved_cell(),
        ));
    }
    resolve_rules.push((
        foreign_code_context_condition(config).await?,
        foreign_resolve_options.resolved_cell(),
    ));

    Ok(ResolveOptionsContext {
        enable_typescript: true,
        enable_react: true,
        enable_mjs_extension: true,
        custom_extensions: config.resolve_extension().owned().await?,
        rules: resolve_rules,
        ..resolve_options_context
    }
    .cell())
}

#[turbo_tasks::task_input(contains_unresolved_vcs)]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct ClientChunkingContextOptions {
    pub mode: Vc<Mode>,
    pub root_path: FileSystemPath,
    pub client_root: FileSystemPath,
    pub client_root_to_root_path: RcStr,
    pub public_path: Vc<RcStr>,
    pub environment: Vc<Environment>,
    pub module_id_strategy: Vc<ModuleIdStrategy>,
    pub export_usage: Vc<OptionBindingUsageInfo>,
    pub unused_references: Vc<UnusedReferences>,
    pub minify: Vc<bool>,
    pub compress: Vc<OptionCompressOptions>,
    pub emitted_source_map_type: Vc<OptionSourceMapType>,
    pub source_map_generation_options: Vc<SourceMapGenerationOptions>,
    pub no_mangling: Vc<bool>,
    pub scope_hoisting: Vc<bool>,
    pub nested_async_chunking: Vc<bool>,
    pub shared_runtime: Vc<bool>,
    pub shared_runtime_chunk: Vc<bool>,
    pub debug_ids: Vc<bool>,
    pub should_use_absolute_url_references: Vc<bool>,
    pub config: Vc<Config>,
}

#[turbo_tasks::function]
pub async fn get_client_chunking_context(
    options: ClientChunkingContextOptions,
) -> Result<Vc<Box<dyn ChunkingContext>>> {
    let ClientChunkingContextOptions {
        mode,
        root_path,
        client_root,
        client_root_to_root_path,
        public_path,
        environment,
        module_id_strategy,
        export_usage,
        unused_references,
        minify,
        compress,
        emitted_source_map_type,
        source_map_generation_options,
        no_mangling,
        scope_hoisting,
        nested_async_chunking,
        shared_runtime,
        shared_runtime_chunk,
        debug_ids,
        should_use_absolute_url_references,
        config,
    } = options;

    let mode = mode.await?;
    let minify = mode.is_production() && *minify.await?;
    let public_path = public_path.owned().await?;

    let runtime_type = {
        #[cfg(feature = "test")]
        {
            match config.runtime_type_str().await?.as_deref() {
                Some(rt) if rt.eq_ignore_ascii_case("Development") => RuntimeType::Development,
                Some(rt) if rt.eq_ignore_ascii_case("Production") => RuntimeType::Production,
                _ => RuntimeType::Dummy,
            }
        }
        #[cfg(not(feature = "test"))]
        {
            mode.runtime_type()
        }
    };

    let mut builder = BrowserChunkingContext::builder(
        root_path.clone(),
        client_root.clone(),
        client_root_to_root_path,
        client_root.clone(),
        client_root.clone(),
        client_root.clone(),
        environment.to_resolved().await?,
        runtime_type,
    )
    .emitted_source_map_type(*emitted_source_map_type.await?)
    .source_map_generation_options(*source_map_generation_options.await?)
    .chunk_base_path(Some(public_path.clone()))
    .asset_base_path(Some(public_path))
    .current_chunk_method(CurrentChunkMethod::DocumentCurrentScript)
    .module_id_strategy(module_id_strategy.to_resolved().await?)
    .export_usage(*export_usage.await?)
    .unused_references(unused_references.to_resolved().await?)
    .debug_ids(*debug_ids.await?)
    .should_use_absolute_url_references(*should_use_absolute_url_references.await?)
    .nested_async_availability(*nested_async_chunking.await?)
    .shared_runtime_chunk(*shared_runtime_chunk.await?);

    if let Some(chunk_loading_global) = &*config
        .client_chunk_loading_global(root_path.clone())
        .await?
    {
        builder = builder.chunk_loading_global(chunk_loading_global.clone());
    }

    builder = builder.cross_origin(*config.cross_origin_loading().await?);

    // Read entry_root_export from config
    if let Some(entry_root_export) = &*config.entry_root_export().await? {
        builder = builder.entry_root_export(Some(entry_root_export.clone()));
    }

    let output = config.output().await?;

    if let Some(prefix) = &output.worker_public_path {
        // Worker entrypoints resolve against the origin, while importScripts resolves against
        // the worker URL. Give both the same base, including when the configured prefix is empty.
        let prefix = prefix.trim_end_matches('/');
        let root = if prefix.is_empty() || prefix.starts_with('/') || prefix.contains("://") {
            ""
        } else {
            "/"
        };
        builder = builder.worker_asset_prefix(Some(format!("{root}{prefix}/").into()));
    }

    if let Some(filename) = &output.filename {
        builder = builder.filename(filename.clone());
    }

    if let Some(chunk_filename) = &output.chunk_filename {
        builder = builder.chunk_filename(chunk_filename.clone());
    }

    if let Some(css_filename) = &output.css_filename {
        builder = builder.css_filename(css_filename.clone());
    }

    if let Some(css_chunk_filename) = &output.css_chunk_filename {
        builder = builder.css_chunk_filename(css_chunk_filename.clone());
    }

    if let Some(asset_module_filename) = &output.asset_module_filename {
        builder = builder.asset_module_filename(asset_module_filename.clone());
    }

    let optimization = config.optimization().await?;
    if mode.is_development() {
        builder = builder
            .hot_module_replacement()
            .dynamic_chunk_content_loading(true);
        if !cfg!(all(target_family = "wasm", target_os = "unknown")) {
            builder = builder.source_map_source_type(SourceMapSourceType::AbsoluteFileUri);
        }

        let dev_server = config.dev_server().await?;
        let lazy = dev_server.lazy_dynamic_imports.unwrap_or_default();
        if matches!(runtime_type, RuntimeType::Development) && dev_server.dynamic_hmr_enabled() {
            builder = builder.dynamic_hmr_chunk_lists();
        }
        builder = builder.manifest_chunks(lazy);
        if !matches!(
            optimization.css_chunking,
            None | Some(CssChunkingConfig::Boolean(false))
        ) {
            // The dev splitter only handles JS. Opt into style groups independently.
            builder = builder.chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                ChunkingConfig {
                    style_groups_algorithm: optimization.css_chunking_algorithm()?,
                    // Keep CSS URLs stable across edits. Lazy routes can introduce new
                    // consumers, so keep their styles separate from the first load.
                    // Graph treats zero as unlimited, hence the one-byte limit.
                    max_merge_chunk_size: if lazy { 1 } else { usize::MAX },
                    ..Default::default()
                },
            );
        }
        if dev_server.share_async_chunks_enabled() {
            // Grouping by consumers can trade a larger first route for fewer repeated downloads.
            builder = builder.dev_chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ChunkingConfig {
                    group_by_direct_imports: true,
                    min_chunk_size: 10_000,
                    max_chunk_count_per_group: 60,
                    max_merge_chunk_size: 100_000,
                    max_chunk_size: 1_000_000,
                    request_cost: Some(10_000),
                    ..Default::default()
                },
            );
        }
    } else {
        let minify_before_chunking = minify && optimization.minify_before_chunking.unwrap_or(true);
        let split_chunks = optimization.split_chunks.as_ref();
        let style_groups_algorithm = optimization.client_css_chunking_algorithm()?;
        let shared_runtime = *shared_runtime.await?;

        let (ecmascript_chunking_config, css_chunking_config) = (
            optimization.client_js_chunking_config(minify_before_chunking),
            match split_chunks.and_then(|sc| sc.css.as_ref()) {
                None => ChunkingConfig {
                    max_merge_chunk_size: 100_000,
                    style_groups_algorithm,
                    ..Default::default()
                },
                Some(config) => {
                    let mut config = ChunkingConfig::from(config);
                    config.style_groups_algorithm = style_groups_algorithm;
                    config
                }
            },
        );

        builder = builder
            .emit_options(
                minify_emit_options(minify, !minify_before_chunking, no_mangling, compress).await?,
            )
            .chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ecmascript_chunking_config,
            )
            .chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                css_chunking_config,
            )
            .chunk_content_hashing(ContentHashing::Direct { length: 13 })
            .shared_runtime(shared_runtime)
            .emit_entry_bootstrap(shared_runtime)
            .module_merging(*scope_hoisting.await?);
    }

    let chunking_context = builder.build();

    // TODO: split chunks not worked as we expect now, check the implementation in
    // turbopack_browser
    tracing::debug!(
        "client chunking config {:?}\n",
        chunking_context
            .chunking_configs()
            .await?
            .iter()
            .map(|(ty, config)| async { Ok((ty.to_string().await?, config.clone())) })
            .try_join()
            .await?,
    );

    Ok(Vc::upcast(chunking_context))
}
