use std::collections::BTreeSet;

use anyhow::Result;
use pack_core::{
    config::Config,
    shared::webpack_rules::{
        WebpackLoaderBuiltinCondition as Condition, emitted_files_location, webpack_loader_options,
    },
};
use turbo_rcstr::rcstr;
use turbo_tasks::{TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_fs::{FileSystem, VirtualFileSystem};

#[tokio::test]
async fn loader_mappings_are_shared_across_conditions() -> Result<()> {
    let tasks = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    tasks
        .run_once(async {
            check_mappings().read_strongly_consistent().await?;
            Ok(())
        })
        .await
}

#[turbo_tasks::function(operation, root)]
async fn check_mappings() -> Result<Vc<()>> {
    let root = VirtualFileSystem::new_with_name(rcstr!("loader-mappings"))
        .root()
        .owned()
        .await?;
    let output = emitted_files_location(root.join("dist")?);
    let config = Config::from_string(Vc::cell(rcstr!(r#"{"entry":[]}"#)));
    let options = async |conditions| {
        let loaders = webpack_loader_options(root.clone(), config, output, conditions)
            .await?
            .expect("style loaders")
            .await?;
        anyhow::Ok((loaders.loader_runner_package, loaders.schema_utils_package))
    };
    let browser = options(BTreeSet::from([Condition::Browser, Condition::Production])).await?;
    let node = options(BTreeSet::from([Condition::Node, Condition::Production])).await?;
    let foreign = options(BTreeSet::from([
        Condition::Node,
        Condition::Production,
        Condition::Foreign,
    ]))
    .await?;
    assert!(browser.0.is_some() && browser.1.is_some());
    assert_eq!(browser, node);
    assert_eq!(browser, foreign);
    Ok(Vc::cell(()))
}
