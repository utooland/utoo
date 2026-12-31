use std::{collections::BTreeSet, str::FromStr};

use anyhow::Result;
use bincode::{Decode, Encode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{OperationValue, ResolvedVc, Vc};
use turbo_tasks_fs::FileSystemPath;
use turbopack::module_options::{
    WebpackLoaderBuiltinConditionSet, WebpackLoaderBuiltinConditionSetMatch, WebpackLoadersOptions,
};
use turbopack_core::{
    emitted_output::EmittedFilesLocation,
    file_source::FileSource,
    resolve::{
        ExternalTraced, ExternalType, ResolveResult, ResolveResultItem, options::ImportMapping,
    },
};

use crate::{
    config::Config,
    embed_js::embed_file_path,
    shared::webpack_rules::{less::get_less_loader_rules, sass::get_sass_loader_rules},
};

pub(crate) mod less;
pub(crate) mod sass;

#[turbo_tasks::task_input]
#[derive(
    Copy,
    Clone,
    Debug,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    Hash,
    Serialize,
    Deserialize,
    OperationValue,
    Encode,
    Decode,
)]
#[serde(rename_all = "kebab-case")]
pub enum WebpackLoaderBuiltinCondition {
    /// Treated as always-present.
    Default,
    /// Client-side code.
    Browser,
    /// Code in `node_modules` that should typically not be modified by webpack loaders.
    Foreign,

    // These are provided by mode:
    Development,
    Production,

    // TODO: These are provided by Runtime:
    /// Server code on the Node.js runtime.
    Node,
    /// Server code on the edge runtime.
    EdgeLight,
}

impl WebpackLoaderBuiltinCondition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Browser => "browser",
            Self::Foreign => "foreign",
            Self::Development => "development",
            Self::Production => "production",
            Self::Node => "node",
            Self::EdgeLight => "edge-light",
        }
    }
}

impl FromStr for WebpackLoaderBuiltinCondition {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "default" => Ok(Self::Default),
            "browser" => Ok(Self::Browser),
            "foreign" => Ok(Self::Foreign),
            "development" => Ok(Self::Development),
            "production" => Ok(Self::Production),
            "node" => Ok(Self::Node),
            "edge-light" => Ok(Self::EdgeLight),
            _ => Err(()),
        }
    }
}

impl PartialEq<WebpackLoaderBuiltinCondition> for &str {
    fn eq(&self, other: &WebpackLoaderBuiltinCondition) -> bool {
        *self == other.as_str()
    }
}

#[turbo_tasks::value]
struct UtooWebpackLoaderBuiltinConditionSet(BTreeSet<WebpackLoaderBuiltinCondition>);
#[turbo_tasks::value_impl]
impl UtooWebpackLoaderBuiltinConditionSet {
    #[turbo_tasks::function]
    fn new(
        conditions: BTreeSet<WebpackLoaderBuiltinCondition>,
    ) -> Vc<Box<dyn WebpackLoaderBuiltinConditionSet>> {
        Vc::upcast::<Box<dyn WebpackLoaderBuiltinConditionSet>>(
            UtooWebpackLoaderBuiltinConditionSet(conditions).cell(),
        )
    }
}

#[turbo_tasks::value_impl]
impl WebpackLoaderBuiltinConditionSet for UtooWebpackLoaderBuiltinConditionSet {
    fn match_condition(&self, condition: &str) -> WebpackLoaderBuiltinConditionSetMatch {
        match WebpackLoaderBuiltinCondition::from_str(condition) {
            Ok(cond) => {
                if self.0.contains(&cond) {
                    WebpackLoaderBuiltinConditionSetMatch::Matched
                } else {
                    WebpackLoaderBuiltinConditionSetMatch::Unmatched
                }
            }
            Err(_) => WebpackLoaderBuiltinConditionSetMatch::Invalid,
        }
    }
}

#[turbo_tasks::value(transparent)]
pub struct OptionWebpackLoadersOptions(Option<ResolvedVc<WebpackLoadersOptions>>);

/// Loader output names are relative to the current compiler's output directory.
#[turbo_tasks::function]
pub fn emitted_files_location(root: FileSystemPath) -> Vc<EmittedFilesLocation> {
    EmittedFilesLocation {
        boundary: root.clone(),
        root,
        rebase: None,
    }
    .cell()
}

#[turbo_tasks::function]
pub async fn webpack_loader_options(
    project_path: FileSystemPath,
    config: Vc<Config>,
    emitted_files_location: ResolvedVc<EmittedFilesLocation>,
    builtin_conditions: BTreeSet<WebpackLoaderBuiltinCondition>,
) -> Result<Vc<OptionWebpackLoadersOptions>> {
    let mut rules = config.webpack_rules(project_path.clone()).owned().await?;

    let (mut sass_rules, mut less_rules) = futures::try_join!(
        get_sass_loader_rules(config.sass_config()),
        get_less_loader_rules(config.less_config()),
    )?;

    rules.append(&mut sass_rules);
    rules.append(&mut less_rules);

    if rules.is_empty() {
        return Ok(Vc::cell(None));
    }

    let target = ResolvedVc::cell(
        if builtin_conditions.contains(&WebpackLoaderBuiltinCondition::Node) {
            rcstr!("node")
        } else {
            rcstr!("web")
        },
    );
    let mode = if builtin_conditions.contains(&WebpackLoaderBuiltinCondition::Development) {
        rcstr!("development")
    } else {
        rcstr!("production")
    };

    Ok(Vc::cell(Some(
        WebpackLoadersOptions {
            rules: ResolvedVc::cell(rules),
            emitted_files_location: Some(emitted_files_location),
            loader_runner_package: Some(loader_runner_package_mapping().to_resolved().await?),
            schema_utils_package: Some(
                schema_utils_package_mapping(config.await?.schema_utils_path.clone())
                    .to_resolved()
                    .await?,
            ),
            builtin_conditions: UtooWebpackLoaderBuiltinConditionSet::new(builtin_conditions)
                .to_resolved()
                .await?,
            target,
            mode,
        }
        .resolved_cell(),
    )))
}

// Loader conditions vary by module. Keep their package mappings stable so
// the resulting execution contexts can share a worker pool.
#[turbo_tasks::function]
fn schema_utils_package_mapping(path: Option<RcStr>) -> Vc<ImportMapping> {
    ImportMapping::External(
        Some(path.unwrap_or_else(|| {
            if cfg!(target_family = "wasm") {
                rcstr!("@utoo/pack/schema-utils")
            } else {
                rcstr!("schema-utils")
            }
        })),
        ExternalType::CommonJs,
        ExternalTraced::Untraced,
    )
    .cell()
}

#[turbo_tasks::function]
#[allow(unused_variables)]
async fn loader_runner_package_mapping() -> Result<Vc<ImportMapping>> {
    Ok(ImportMapping::Direct(
        ResolveResult::primary(ResolveResultItem::Source(ResolvedVc::upcast(
            FileSource::new(
                embed_file_path(rcstr!("loader-runner/lib/LoaderRunner.js"))
                    .owned()
                    .await?,
            )
            .to_resolved()
            .await?,
        )))
        .resolved_cell(),
    )
    .cell())
}

// getOptions(schema) distinguishes a missing option from an explicit null.
fn style_loader_options(key: &str, options: Map<String, Value>) -> Map<String, Value> {
    let mut loader = Map::new();
    loader.insert("sourceMap".into(), Value::Bool(true));
    if let Some(value) = options.get("implementation") {
        loader.insert("implementation".into(), value.clone());
    }
    if let Some(value) = options
        .get("prependData")
        .or_else(|| options.get("additionalData"))
    {
        loader.insert("additionalData".into(), value.clone());
    }
    loader.insert(key.into(), Value::Object(options));
    loader
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn preserves_explicit_style_options_without_inventing_nulls() {
        for key in ["sassOptions", "lessOptions"] {
            let defaults = style_loader_options(key, Map::new());
            assert!(!defaults.contains_key("implementation"));
            assert!(!defaults.contains_key("additionalData"));
            let options =
                json!({"implementation": null, "prependData": "", "additionalData": "fallback"});
            let explicit = style_loader_options(key, options.as_object().unwrap().clone());
            assert_eq!(explicit.get("implementation"), Some(&Value::Null));
            assert_eq!(explicit["additionalData"], "");
            assert_eq!(explicit[key], options);
            let null = style_loader_options(
                key,
                Map::from_iter([("additionalData".into(), Value::Null)]),
            );
            assert_eq!(null.get("additionalData"), Some(&Value::Null));
        }
    }
}
