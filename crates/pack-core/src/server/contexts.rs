use std::collections::BTreeSet;

use anyhow::Result;
use bincode::{Decode, Encode};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_env::EnvMap;
use turbo_tasks_fs::FileSystemPath;
use turbopack::module_options::{
    CssOptionsContext, EcmascriptOptionsContext, ExternalsTracingOptions, JsxTransformOptions,
    ModuleOptionsContext, ModuleRule, TypescriptTransformOptions, side_effect_free_packages_glob,
};
use turbopack_core::{
    chunk::{
        ChunkingConfig, SourceMapSourceType, UnusedReferences, chunk_id_strategy::ModuleIdStrategy,
    },
    compile_time_defines,
    compile_time_info::CompileTimeInfo,
    environment::{Environment, ExecutionEnvironment, NodeJsEnvironment, NodeJsVersion},
    module_graph::binding_usage_info::OptionBindingUsageInfo,
    source_map::{OptionSourceMapType, SourceMapGenerationOptions},
};
use turbopack_css::chunk::CssChunkType;
use turbopack_ecmascript::{
    AnalyzeMode, chunk::EcmascriptChunkType, transform::ReactCompilerTarget,
};
use turbopack_node::{
    execution_context::ExecutionContext,
    transforms::postcss::{PostCssConfigLocation, PostCssTransformOptions},
};
use turbopack_nodejs::NodeJsChunkingContext;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;

use crate::{
    config::{Config, ExternalsConfig, OptionCompressOptions, ProviderConfig},
    import_map::get_postcss_package_mapping,
    mode::Mode,
    server::{
        import_map::{get_server_fallback_import_map, get_server_import_map},
        transforms::get_server_transforms_rules,
    },
    shared::{
        contexts::{defines, free_vars},
        resolve::externals_plugin::ExternalsPlugin,
        transforms::{
            css_modules::get_auto_css_modules_rule,
            jsx_import_preserver::get_jsx_import_preserver_rule,
            remove_console::get_remove_console_transform_rule,
            styled_components::get_styled_components_transform_rule,
            styled_jsx::get_styled_jsx_transform_rule,
            swc_ecma_transform_plugins::get_swc_ecma_transform_plugin_rule,
            type_only_import::get_type_only_import_rule,
        },
        webpack_rules::{
            WebpackLoaderBuiltinCondition, emitted_files_location, webpack_loader_options,
        },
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

#[turbo_tasks::function]
pub async fn get_server_compile_time_info(
    browserslist_query: RcStr,
    define_env: Vc<EnvMap>,
    mode: Vc<Mode>,
    provider_config: Vc<ProviderConfig>,
    import_meta_env_base_url: RcStr,
) -> Result<Vc<CompileTimeInfo>> {
    let mut define_env = (*define_env.await?).clone();
    define_env.extend([(
        "process.env.NODE_ENV".into(),
        serde_json::to_string(mode.await?.node_env())
            .unwrap()
            .into(),
    )]);
    let define_env = Vc::cell(define_env);

    let distribs = browserslist::resolve(
        browserslist_query.split(","),
        &browserslist::Opts {
            ignore_unknown_versions: true,
            ..Default::default()
        },
    );

    let node_version = match distribs {
        Ok(distribs) => {
            if let Some(distrib) = distribs.first()
                && distrib.name() == "node"
            {
                NodeJsVersion::Static(ResolvedVc::cell(distrib.version().into()))
            } else {
                NodeJsVersion::default()
            }
        }
        Err(_) => NodeJsVersion::default(),
    };

    let environment = NodeJsEnvironment {
        node_version: node_version.resolved_cell(),
        ..Default::default()
    };

    CompileTimeInfo::builder(
        Environment::new(ExecutionEnvironment::NodeJsLambda(
            environment.resolved_cell(),
        ))
        .to_resolved()
        .await?,
    )
    .defines(defines(define_env).to_resolved().await?)
    .free_var_references(free_vars(define_env, provider_config).to_resolved().await?)
    .import_meta_env_base_url(import_meta_env_base_url)
    .cell()
    .await
}

#[turbo_tasks::function]
async fn tracing_compile_time_info() -> Result<Vc<CompileTimeInfo>> {
    CompileTimeInfo::builder(
        Environment::new(ExecutionEnvironment::NodeJsLambda(
            NodeJsEnvironment::default().resolved_cell(),
        ))
        .to_resolved()
        .await?,
    )
    // External packages execute in Node, outside Pack's compile-time environment. Keep both
    // branches of environment checks, as Next does for Node's CommonJS named-export detection.
    .defines(compile_time_defines!(process.env.TURBOPACK = "1").resolved_cell())
    .cell()
    .await
}

#[turbo_tasks::function]
pub async fn get_server_module_options_context(
    project_path: FileSystemPath,
    output_root: FileSystemPath,
    execution_context: ResolvedVc<ExecutionContext>,
    env: ResolvedVc<Environment>,
    mode: Vc<Mode>,
    config: Vc<Config>,
) -> Result<Vc<ModuleOptionsContext>> {
    let mode_ref = mode.await?;
    let emitted_files_location = emitted_files_location(output_root).to_resolved().await?;

    let tsconfig = get_typescript_transform_options(project_path.clone())
        .to_resolved()
        .await?;
    let decorators_options = get_decorators_transform_options(project_path.clone());
    let enable_mdx_rs = *config.mdx().await?;

    let jsx_transform_options = get_jsx_transform_options(mode, config, false)
        .to_resolved()
        .await?;
    let classic_jsx_runtime = config
        .react()
        .await?
        .runtime
        .as_ref()
        .is_some_and(|runtime| runtime.as_str() == "classic");

    let mut loader_conditions = BTreeSet::new();
    loader_conditions.insert(WebpackLoaderBuiltinCondition::Node);
    loader_conditions.extend(mode.await?.webpack_loader_conditions());

    // A separate webpack rules will be applied to codes matching foreign_code_context_condition.
    // This allows to import codes from node_modules that requires webpack loaders, which dev
    // implicitly does by default.
    let mut foreign_conditions = loader_conditions.clone();
    foreign_conditions.insert(WebpackLoaderBuiltinCondition::Foreign);

    let foreign_enable_webpack_loaders = *webpack_loader_options(
        project_path.clone(),
        config,
        *emitted_files_location,
        foreign_conditions,
    )
    .await?;

    // Now creates a webpack rules that applies to all codes.
    let enable_webpack_loaders = *webpack_loader_options(
        project_path.clone(),
        config,
        *emitted_files_location,
        loader_conditions,
    )
    .await?;

    let module_fragments_enabled_for_user_code = *config
        .module_fragments_enabled_for_user_code(mode_ref.is_development())
        .await?;
    let module_fragments_enabled_for_foreign_code = *config
        .module_fragments_enabled_for_foreign_code(mode_ref.is_development())
        .await?;
    let target_browsers = env.runtime_versions();

    let mut server_rules = get_server_transforms_rules(config, false).await?;
    let mut foreign_server_rules = get_server_transforms_rules(config, true).await?;

    let jsx_import_preserver_rule = get_jsx_import_preserver_rule(classic_jsx_runtime);
    server_rules.push(jsx_import_preserver_rule.clone());
    foreign_server_rules.push(jsx_import_preserver_rule);

    server_rules.push(get_type_only_import_rule(enable_mdx_rs.is_some()));
    foreign_server_rules.push(get_type_only_import_rule(enable_mdx_rs.is_some()));

    // Ignore .d.ts files - they are TypeScript declaration files and should not be bundled
    let ignore_dts_rule = ModuleRule::new(
        turbopack::module_options::RuleCondition::ResourcePathEndsWith(".d.ts".to_string()),
        vec![turbopack::module_options::ModuleRuleEffect::Ignore],
    );
    server_rules.push(ignore_dts_rule.clone());
    foreign_server_rules.push(ignore_dts_rule);

    let styles = config.styles().await?;
    if styles.auto_css_modules.unwrap_or(true) {
        server_rules.push(get_auto_css_modules_rule());
    }

    let additional_rules: Vec<ModuleRule> = vec![
        get_swc_ecma_transform_plugin_rule(config, project_path.clone()).await?,
        get_styled_components_transform_rule(config).await?,
        get_styled_jsx_transform_rule(config, target_browsers).await?,
        get_remove_console_transform_rule(config).await?,
    ]
    .into_iter()
    .flatten()
    .collect();

    server_rules.extend(additional_rules);

    let server_config = config.server().await?;
    if server_config.function.is_some() {
        use crate::server_reference::server_directive_transformer::ServerDirectiveTransformer;
        use crate::shared::transforms::{EcmascriptTransformStage, get_ecma_transform_rule};

        server_rules.push(get_ecma_transform_rule(
            Box::new(ServerDirectiveTransformer::new(
                turbo_rcstr::rcstr!("server-reference"),
                turbo_rcstr::rcstr!("@utoo/server-function/client"),
                Some(turbo_rcstr::rcstr!("@utoo/server-function/server")),
                true,
            )),
            false,
            EcmascriptTransformStage::Preprocess,
        ));
    }

    let postcss_config_content = (*config.postcss_config_content().await?).clone();
    let postcss_transform_options = Some(PostCssTransformOptions {
        postcss_package: Some(get_postcss_package_mapping(config).to_resolved().await?),
        config_location: PostCssConfigLocation::ProjectPathOrLocalPath,
        config_content: postcss_config_content,
        emitted_files_location: Some(emitted_files_location),
        ..Default::default()
    });

    let postcss_foreign_transform_options =
        postcss_transform_options
            .as_ref()
            .map(|postcss_transform_options| {
                PostCssTransformOptions {
                    // For node_modules we don't want to resolve postcss config relative to the file being
                    // compiled, instead it only uses the project root postcss config.
                    config_location: PostCssConfigLocation::ProjectPath,
                    ..postcss_transform_options.clone()
                }
            });

    let enable_postcss_transform = postcss_transform_options
        .map(|postcss_transform_options| postcss_transform_options.resolved_cell());
    let enable_foreign_postcss_transform = postcss_foreign_transform_options
        .map(|postcss_foreign_transform_options| postcss_foreign_transform_options.resolved_cell());

    let source_map_generation_options = *config.source_map_generation_options().await?;
    let css_modules_pattern = styles
        .css_modules
        .as_ref()
        .and_then(|css_modules| css_modules.local_ident_pattern());
    let enable_rust_react_compiler = *config.rust_react_compiler().await?;
    let rust_react_compiler_target: ReactCompilerTarget =
        *config.rust_react_compiler_target().await?;

    let bundle_analysis = *config.is_bundle_analysis().await?;
    let enable_externals_tracing = if bundle_analysis {
        Some(
            ExternalsTracingOptions {
                tracing_root: project_path.clone(),
                compile_time_info: tracing_compile_time_info().to_resolved().await?,
            }
            .resolved_cell(),
        )
    } else {
        None
    };
    let module_options_context = ModuleOptionsContext {
        ecmascript: EcmascriptOptionsContext {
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
        analyze_mode: if bundle_analysis {
            AnalyzeMode::code_generation_and_tracing()
        } else {
            AnalyzeMode::code_generation()
        },
        enable_externals_tracing,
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
        module_rules: foreign_server_rules,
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
                foreign_code_context_condition(config).await?,
                foreign_codes_options_context.resolved_cell(),
            ),
            (
                internal_assets_conditions().await?,
                internal_context.resolved_cell(),
            ),
        ],
        module_rules: server_rules,
        ..module_options_context
    }
    .cell();

    Ok(module_options_context)
}

#[turbo_tasks::function]
pub async fn get_server_resolve_options_context(
    project_path: FileSystemPath,
    mode: Vc<Mode>,
    config: Vc<Config>,
    externals_config: Vc<ExternalsConfig>,
    execution_context: Vc<ExecutionContext>,
    pack_path: FileSystemPath,
) -> Result<Vc<ResolveOptionsContext>> {
    let server_import_map =
        get_server_import_map(project_path.clone(), config, execution_context, pack_path)
            .to_resolved()
            .await?;
    let server_fallback_import_map = get_server_fallback_import_map().to_resolved().await?;

    let external_config = *externals_config.to_resolved().await?;

    let externals_plugin = ExternalsPlugin::new(
        project_path.clone(),
        project_path.root().owned().await?,
        external_config,
        *config.is_bundle_analysis().await?,
    )
    .to_resolved()
    .await?;

    let custom_conditions = vec!["node".into(), mode.await?.condition().into()];
    let resolve_options_context = ResolveOptionsContext {
        enable_node_modules: Some(project_path.root().owned().await?),
        server_relative_root: Some(project_path.clone()),
        enable_node_externals: true,
        enable_mjs_extension: true,
        enable_node_native_modules: true,
        custom_conditions,
        import_map: Some(server_import_map),
        fallback_import_map: Some(server_fallback_import_map),
        // Node honors neither the `module` main field nor the `module` exports condition; both are
        // bundler-only conventions. Enabling them on a node target makes a `require()` (or `import`)
        // of a package without an `exports` field resolve the ESM `module` build instead of the CJS
        // `main` Node would load — yielding the ESM namespace (`{ default, __esModule }`) so named
        // access becomes `undefined` (e.g. `require('json5').parse`). Keep it off to match Node.
        // See https://github.com/utooland/utoo/issues/3185
        module: false,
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

    Ok(ResolveOptionsContext {
        enable_typescript: true,
        enable_react: true,
        enable_mjs_extension: true,
        custom_extensions: config.server_resolve_extension().owned().await?,
        rules: vec![(
            foreign_code_context_condition(config).await?,
            foreign_resolve_options.resolved_cell(),
        )],
        ..resolve_options_context
    }
    .cell())
}

#[turbo_tasks::task_input(contains_unresolved_vcs)]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct ServerChunkingContextOptions {
    pub mode: Vc<Mode>,
    pub config: Vc<Config>,
    pub root_path: FileSystemPath,
    pub node_root: FileSystemPath,
    pub node_root_to_root_path: RcStr,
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
    pub shared_runtime_chunk: Vc<bool>,
    pub debug_ids: Vc<bool>,
}

// By default, assets are server assets, but the StructuredImageModuleType ones are on the server
#[turbo_tasks::function]
pub async fn get_server_chunking_context(
    options: ServerChunkingContextOptions,
) -> Result<Vc<NodeJsChunkingContext>> {
    let ServerChunkingContextOptions {
        mode,
        config,
        root_path,
        node_root,
        node_root_to_root_path,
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
        shared_runtime_chunk,
        debug_ids,
    } = options;
    #[cfg(not(feature = "test"))]
    let _ = &config;
    let mode = mode.await?;
    let runtime_type = {
        #[cfg(feature = "test")]
        {
            use turbopack_ecmascript_runtime::RuntimeType;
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
    let mut builder = NodeJsChunkingContext::builder(
        root_path,
        node_root.clone(),
        node_root_to_root_path,
        node_root.clone(),
        node_root.clone(),
        node_root.clone(),
        environment.to_resolved().await?,
        runtime_type,
    )
    .emit_options(minify_emit_options(*minify.await?, true, no_mangling, compress).await?)
    .emitted_source_map_type(*emitted_source_map_type.await?)
    .source_map_generation_options(*source_map_generation_options.await?)
    .module_id_strategy(module_id_strategy.to_resolved().await?)
    .export_usage(*export_usage.await?)
    .unused_references(unused_references.to_resolved().await?)
    .debug_ids(*debug_ids.await?)
    .nested_async_availability(*nested_async_chunking.await?)
    .shared_runtime_chunk(*shared_runtime_chunk.await?);

    if mode.is_development() {
        if !cfg!(all(target_family = "wasm", target_os = "unknown")) {
            builder = builder.source_map_source_type(SourceMapSourceType::AbsoluteFileUri);
        }
    } else {
        let style_groups_algorithm = config.css_chunking_algorithm().owned().await?;

        builder = builder
            .source_map_source_type(SourceMapSourceType::RelativeUri)
            .chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ChunkingConfig {
                    min_chunk_size: 20_000,
                    max_chunk_count_per_group: 100,
                    max_merge_chunk_size: 100_000,
                    ..Default::default()
                },
            )
            .chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                ChunkingConfig {
                    max_merge_chunk_size: 100_000,
                    style_groups_algorithm,
                    ..Default::default()
                },
            )
            .module_merging(*scope_hoisting.await?);
    }

    Ok(builder.build())
}
