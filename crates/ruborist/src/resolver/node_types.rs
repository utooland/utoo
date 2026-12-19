//! Node dependency-type propagation (prod/dev/optional/peer).
//!
//! A self-contained graph-analysis pass with no coupling to resolution: the
//! BFS only builds graph structure, and this pass — run once after the tree
//! is complete — is the single source of truth for node types.

use std::collections::{HashMap, HashSet, VecDeque};

use petgraph::graph::NodeIndex;

use crate::model::graph::{DependencyGraph, PackageNode};
use crate::model::node::EdgeType;

/// Each bit describes *all* paths to a node. The union of dev and optional
/// paths needs its own bit. A dev-only path plus an optional-only path still
/// allows omission when both categories are excluded.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct NodeFlags {
    dev: bool,
    optional: bool,
    dev_or_optional: bool,
    peer: bool,
}

impl NodeFlags {
    fn of(node: &PackageNode) -> Self {
        Self {
            dev: node.is_dev,
            optional: node.is_optional,
            dev_or_optional: node.is_dev || node.is_optional || node.is_dev_optional,
            peer: node.is_peer,
        }
    }

    fn through(source: &PackageNode, edge: EdgeType) -> Self {
        // Every importer starts an independent path, even if another
        // workspace also depends on it.
        let mut flags = if source.is_root() || source.is_workspace() {
            Self::default()
        } else {
            Self::of(source)
        };
        flags.dev |= edge == EdgeType::Dev;
        flags.optional |= edge == EdgeType::Optional;
        flags.dev_or_optional |= flags.dev || flags.optional;
        flags.peer |= edge == EdgeType::Peer;
        flags
    }

    fn intersect(self, path: Self) -> Self {
        Self {
            dev: self.dev && path.dev,
            optional: self.optional && path.optional,
            dev_or_optional: self.dev_or_optional && path.dev_or_optional,
            peer: self.peer && path.peer,
        }
    }
}

/// Add a path to the target, returning whether its children need revisiting.
pub fn update_node_type_from_edge(
    graph: &mut DependencyGraph,
    from_index: NodeIndex,
    to_index: NodeIndex,
    edge_type: &EdgeType,
) -> bool {
    let path = NodeFlags::through(&graph.graph[from_index], *edge_type);
    let target = &mut graph.graph[to_index];
    let before = NodeFlags::of(target);
    let visited = target.is_prod || before != NodeFlags::default();
    let flags = if visited {
        before.intersect(path)
    } else {
        path
    };
    if visited && flags == before {
        return false;
    }

    target.is_prod = flags == NodeFlags::default();
    target.is_dev = flags.dev;
    target.is_optional = flags.optional;
    target.is_dev_optional = flags.dev_or_optional && !flags.dev && !flags.optional;
    target.is_peer = flags.peer;
    true
}

/// Multiple sections of one importer can resolve to the same package. Keep
/// the original edges for lockfile metadata, but use npm's effective local
/// declaration before combining paths from different importers.
fn resolved_paths(graph: &DependencyGraph, source: NodeIndex) -> Vec<(NodeIndex, EdgeType)> {
    let paths = graph
        .get_dependency_edges(source)
        .into_iter()
        // Optional peers only bind to packages supplied by other paths.
        .filter(|(_, edge)| edge.valid && !edge.optional_peer)
        .filter_map(|(_, edge)| Some((edge.to?, edge.edge_type)));
    let node = &graph.graph[source];
    if !node.is_root() && !node.is_workspace() {
        return paths.collect();
    }

    let priority = |kind| match kind {
        EdgeType::Peer => 0,
        EdgeType::Prod => 1,
        EdgeType::Optional => 2,
        EdgeType::Dev => 3,
    };
    let mut effective = HashMap::new();
    for (to, kind) in paths {
        let current = effective.entry(to).or_insert(kind);
        if priority(kind) > priority(*current) {
            *current = kind;
        }
    }
    effective.into_iter().collect()
}

/// Assign dependency types (prod/dev/optional/peer) across the whole graph.
///
/// This is the single source of truth for node types: the BFS only builds graph
/// structure and never touches types, so this pass — run once after the tree is
/// complete — cannot observe a half-built tree and therefore can't leave stale
/// `dev` marks on the subtree of a node that turns out to be prod (the bug that
/// motivated centralizing it here).
///
/// It applies the per-edge propagation rules ([`update_node_type_from_edge`])
/// over every resolved edge, starting from the importer roots (whose
/// `is_root`/edge type seeds their direct deps) and re-queuing a node's children
/// whenever its flags change, until nothing changes.
///
/// After the first visit, a flag can only be cleared by another path. Each
/// node changes at most a constant number of times, including in cycles.
pub fn compute_node_types(graph: &mut DependencyGraph) {
    // Seed only the importers (root + workspace members); their edge types seed
    // their direct deps, and the fixpoint re-queues every changed node's
    // children, so the whole reachable graph is covered without visiting leaves
    // that have nothing to propagate.
    let mut worklist: VecDeque<NodeIndex> = graph
        .graph
        .node_indices()
        .filter(|&i| {
            graph
                .get_node(i)
                .is_some_and(|n| n.is_root() || n.is_workspace())
        })
        .collect();
    let mut queued: HashSet<NodeIndex> = worklist.iter().copied().collect();

    while let Some(src) = worklist.pop_front() {
        queued.remove(&src);

        for (to, edge_type) in resolved_paths(graph, src) {
            if update_node_type_from_edge(graph, src, to, &edge_type) && queued.insert(to) {
                worklist.push_back(to);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use super::*;
    use crate::model::manifest::CoreVersionManifest;
    use crate::model::package_json::PackageJson;

    fn create_version_manifest(name: &str, version: &str) -> CoreVersionManifest {
        CoreVersionManifest {
            name: name.to_string(),
            version: version.to_string(),
            ..Default::default()
        }
    }

    // Helper to create a graph with source -> target for testing update_node_type_from_edge
    // Returns (graph, source_index, target_index) where source is NOT root
    fn create_source_target_graph() -> (DependencyGraph, NodeIndex, NodeIndex) {
        let root_pkg = PackageJson::new("root", "1.0.0");
        let mut graph = DependencyGraph::from_package_json(PathBuf::from("."), root_pkg);

        // Add source node (non-root)
        let source = PackageNode::from_version_manifest(
            "source".to_string(),
            PathBuf::from("node_modules/source"),
            Arc::new(create_version_manifest("source", "1.0.0")),
        );
        let source_index = graph.add_node(source);

        // Add target node
        let target = PackageNode::from_version_manifest(
            "target".to_string(),
            PathBuf::from("node_modules/target"),
            Arc::new(create_version_manifest("target", "1.0.0")),
        );
        let target_index = graph.add_node(target);

        (graph, source_index, target_index)
    }

    #[test]
    fn test_update_node_type_prod_optional_edge() {
        // prod source with optional edge -> target is optional only
        let (mut graph, source_index, target_index) = create_source_target_graph();

        // Mark source as prod
        graph.get_node_mut(source_index).unwrap().is_prod = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Optional);

        let target = graph.get_node(target_index).unwrap();
        assert!(!target.is_prod, "should not be prod");
        assert!(!target.is_dev, "should not be dev");
        assert!(target.is_optional, "should be optional");
    }

    #[test]
    fn test_update_node_type_dev_optional_edge() {
        // dev source with optional edge -> target is dev + optional
        let (mut graph, source_index, target_index) = create_source_target_graph();

        // Mark source as dev
        graph.get_node_mut(source_index).unwrap().is_dev = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Optional);

        let target = graph.get_node(target_index).unwrap();
        assert!(!target.is_prod, "should not be prod");
        assert!(target.is_dev, "should be dev");
        assert!(target.is_optional, "should be optional");
    }

    #[test]
    fn test_update_node_type_prod_prod_edge() {
        // prod source with prod edge -> target is prod
        let (mut graph, source_index, target_index) = create_source_target_graph();

        graph.get_node_mut(source_index).unwrap().is_prod = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Prod);

        let target = graph.get_node(target_index).unwrap();
        assert!(target.is_prod, "should be prod");
        assert!(!target.is_dev, "should not be dev");
        assert!(!target.is_optional, "should not be optional");
    }

    #[test]
    fn test_update_node_type_dev_prod_edge() {
        // dev source with prod edge -> target is dev only
        let (mut graph, source_index, target_index) = create_source_target_graph();

        graph.get_node_mut(source_index).unwrap().is_dev = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Prod);

        let target = graph.get_node(target_index).unwrap();
        assert!(!target.is_prod, "should not be prod");
        assert!(target.is_dev, "should be dev");
        assert!(!target.is_optional, "should not be optional");
    }

    #[test]
    fn test_update_node_type_dev_optional_source_propagates_both() {
        // dev+optional source with prod edge -> target is dev + optional
        let (mut graph, source_index, target_index) = create_source_target_graph();

        // A single path requires both dev and optional dependencies
        graph.get_node_mut(source_index).unwrap().is_dev = true;
        graph.get_node_mut(source_index).unwrap().is_optional = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Prod);

        let target = graph.get_node(target_index).unwrap();
        assert!(!target.is_prod, "should not be prod");
        assert!(target.is_dev, "should be dev (inherited from source)");
        assert!(
            target.is_optional,
            "should be optional (inherited from source)"
        );
    }

    #[tokio::test]
    async fn workspace_member_dev_dependency_sets_dev_flag_in_lock() {
        use std::path::Path;

        use serde_json::json;

        use crate::model::node::{DevDeps, PeerDeps};
        use crate::resolver::builder::{
            BuildDepsConfig, add_workspace_member, build_deps_with_config,
        };
        use crate::resolver::edges::{EdgeContext, add_edges_from};
        use crate::traits::progress::NoopReceiver;
        use crate::traits::registry::mock::MockRegistryClient;

        let root_pkg: PackageJson = serde_json::from_value(json!({
            "name": "ws-root",
            "version": "1.0.0",
            "workspaces": ["packages/*"]
        }))
        .unwrap();
        let app_pkg: PackageJson = serde_json::from_value(json!({
            "name": "app",
            "version": "1.0.0",
            "dependencies": { "prod-lib": "1.0.0" },
            "devDependencies": { "win-only-dev": "1.0.0" }
        }))
        .unwrap();

        let mut registry = MockRegistryClient::new();
        registry.add_package(
            "prod-lib",
            "1.0.0",
            serde_json::from_value(json!({
                "name": "prod-lib",
                "version": "1.0.0",
                "dist": { "tarball": "https://registry.test/prod-lib-1.0.0.tgz" }
            }))
            .unwrap(),
        );
        registry.add_package(
            "win-only-dev",
            "1.0.0",
            serde_json::from_value(json!({
                "name": "win-only-dev",
                "version": "1.0.0",
                "os": ["win32"],
                "dependencies": { "win-only-sub": "1.0.0" },
                "dist": { "tarball": "https://registry.test/win-only-dev-1.0.0.tgz" }
            }))
            .unwrap(),
        );
        registry.add_package(
            "win-only-sub",
            "1.0.0",
            serde_json::from_value(json!({
                "name": "win-only-sub",
                "version": "1.0.0",
                "dist": { "tarball": "https://registry.test/win-only-sub-1.0.0.tgz" }
            }))
            .unwrap(),
        );

        let root_path = Path::new("/project");
        let mut graph = DependencyGraph::from_package_json(root_path.into(), root_pkg.clone());
        let root_index = graph.root_index;
        let edge_ctx = EdgeContext::new(PeerDeps::Include, DevDeps::Include);
        add_edges_from(&mut graph, root_index, &root_pkg, &edge_ctx);
        add_workspace_member(
            &mut graph,
            root_index,
            "app",
            root_path.join("packages/app"),
            &app_pkg,
            &edge_ctx,
        );

        build_deps_with_config(
            &mut graph,
            &registry,
            BuildDepsConfig::default().with_peer_deps(PeerDeps::Include),
            &NoopReceiver,
        )
        .await
        .unwrap();

        let (packages, _) = graph.serialize_to_packages_pruned(root_path);
        assert_eq!(packages["node_modules/win-only-dev"].dev, Some(true));
        assert_eq!(packages["node_modules/win-only-sub"].dev, Some(true));
        assert_eq!(packages["node_modules/prod-lib"].dev, None);
    }

    #[tokio::test]
    async fn optional_peer_does_not_promote_optional_dep_to_prod() {
        use std::path::Path;

        use serde_json::json;

        use crate::model::node::{DevDeps, PeerDeps};
        use crate::resolver::builder::{BuildDepsConfig, build_deps_with_config};
        use crate::resolver::edges::{EdgeContext, add_edges_from};
        use crate::traits::progress::NoopReceiver;
        use crate::traits::registry::mock::MockRegistryClient;

        let mut registry = MockRegistryClient::new();
        registry.add_package(
            "lib",
            "1.0.0",
            serde_json::from_value(json!({
                "name": "lib",
                "version": "1.0.0",
                "peerDependencies": { "native": "*" },
                "peerDependenciesMeta": { "native": { "optional": true } },
                "dist": { "tarball": "https://registry.test/lib-1.0.0.tgz" }
            }))
            .unwrap(),
        );
        registry.add_package(
            "native",
            "1.0.0",
            serde_json::from_value(json!({
                "name": "native",
                "version": "1.0.0",
                "os": ["never-matching-os"],
                "dist": { "tarball": "https://registry.test/native-1.0.0.tgz" }
            }))
            .unwrap(),
        );

        let root_path = Path::new("/project");

        // 1. Root optionalDependencies + lib optional peer -> native stays optional.
        let opt_root: PackageJson = serde_json::from_value(json!({
            "name": "root",
            "version": "1.0.0",
            "dependencies": { "lib": "1.0.0" },
            "optionalDependencies": { "native": "1.0.0" }
        }))
        .unwrap();
        let mut graph = DependencyGraph::from_package_json(root_path.into(), opt_root.clone());
        let root_index = graph.root_index;
        add_edges_from(
            &mut graph,
            root_index,
            &opt_root,
            &EdgeContext::new(PeerDeps::Include, DevDeps::Include),
        );
        build_deps_with_config(
            &mut graph,
            &registry,
            BuildDepsConfig::default().with_peer_deps(PeerDeps::Include),
            &NoopReceiver,
        )
        .await
        .unwrap();
        let (packages, _) = graph.serialize_to_packages_pruned(root_path);
        assert_eq!(packages["node_modules/native"].optional, Some(true));
        assert_eq!(packages["node_modules/native"].dev, None);

        // 2. Root devDependencies + lib optional peer -> native stays required dev (not optional).
        let dev_root: PackageJson = serde_json::from_value(json!({
            "name": "root",
            "version": "1.0.0",
            "dependencies": { "lib": "1.0.0" },
            "devDependencies": { "native": "1.0.0" }
        }))
        .unwrap();
        let mut graph = DependencyGraph::from_package_json(root_path.into(), dev_root.clone());
        let root_index = graph.root_index;
        add_edges_from(
            &mut graph,
            root_index,
            &dev_root,
            &EdgeContext::new(PeerDeps::Include, DevDeps::Include),
        );
        build_deps_with_config(
            &mut graph,
            &registry,
            BuildDepsConfig::default().with_peer_deps(PeerDeps::Include),
            &NoopReceiver,
        )
        .await
        .unwrap();
        let (packages, _) = graph.serialize_to_packages_pruned(root_path);
        assert_eq!(packages["node_modules/native"].dev, Some(true));
        assert_eq!(packages["node_modules/native"].optional, None);

        // 3. Root dependencies + lib optional peer -> native stays required prod.
        let prod_root: PackageJson = serde_json::from_value(json!({
            "name": "root",
            "version": "1.0.0",
            "dependencies": { "lib": "1.0.0", "native": "1.0.0" }
        }))
        .unwrap();
        let mut graph = DependencyGraph::from_package_json(root_path.into(), prod_root.clone());
        let root_index = graph.root_index;
        add_edges_from(
            &mut graph,
            root_index,
            &prod_root,
            &EdgeContext::new(PeerDeps::Include, DevDeps::Include),
        );
        build_deps_with_config(
            &mut graph,
            &registry,
            BuildDepsConfig::default().with_peer_deps(PeerDeps::Include),
            &NoopReceiver,
        )
        .await
        .unwrap();
        let (packages, _) = graph.serialize_to_packages_pruned(root_path);
        assert_eq!(packages["node_modules/native"].optional, None);
        assert_eq!(packages["node_modules/native"].dev, None);

        // Case 3: Root declares `peerDependencies.native = "*"` (required peer)
        // and depends on `lib` whose `peerDependenciesMeta.native.optional = true`.
        // The optional peer edge from `lib` must not downgrade `native` to optional.
        let peer_root: PackageJson = serde_json::from_value(serde_json::json!({
            "name": "root",
            "version": "1.0.0",
            "dependencies": { "lib": "1.0.0" },
            "peerDependencies": { "native": "*" }
        }))
        .unwrap();
        let mut graph = DependencyGraph::from_package_json(root_path.into(), peer_root.clone());
        let root_index = graph.root_index;
        add_edges_from(
            &mut graph,
            root_index,
            &peer_root,
            &EdgeContext::new(PeerDeps::Include, DevDeps::Include),
        );
        build_deps_with_config(
            &mut graph,
            &registry,
            BuildDepsConfig::default().with_peer_deps(PeerDeps::Include),
            &NoopReceiver,
        )
        .await
        .unwrap();
        let (packages, _) = graph.serialize_to_packages_pruned(root_path);
        assert_eq!(packages["node_modules/native"].peer, Some(true));
        assert_eq!(packages["node_modules/native"].optional, None);
        assert_eq!(packages["node_modules/native"].dev, None);
    }

    #[test]
    fn shared_paths_are_order_independent_and_propagate_to_children() {
        for reverse in [false, true] {
            for kind in [EdgeType::Peer, EdgeType::Optional, EdgeType::Prod] {
                let (mut graph, shared, child) = create_source_target_graph();
                let root = graph.root_index;
                let app = graph.add_node(PackageNode::workspace_from_package_json(
                    PathBuf::from("packages/app"),
                    PackageJson::new("app", "1.0.0"),
                ));
                let mut paths = [(root, kind), (app, EdgeType::Dev)];
                if reverse {
                    paths.reverse();
                }
                for (from, edge) in paths {
                    update_node_type_from_edge(&mut graph, from, shared, &edge);
                    update_node_type_from_edge(&mut graph, shared, child, &EdgeType::Prod);
                }
                for index in [shared, child] {
                    let node = graph.get_node(index).unwrap();
                    assert!(
                        !node.is_dev && !node.is_peer && !node.is_optional,
                        "{node:?}"
                    );
                    assert_eq!(node.is_dev_optional, kind == EdgeType::Optional);
                    assert_eq!(node.is_prod, kind != EdgeType::Optional);
                }
            }
        }
    }

    #[test]
    fn same_importer_uses_effective_declaration_in_either_order() {
        use EdgeType::{Dev, Optional, Peer, Prod};

        for (first, second, expected) in [
            (Dev, Peer, Dev),
            (Dev, Optional, Dev),
            (Dev, Prod, Dev),
            (Optional, Peer, Optional),
            (Prod, Peer, Prod),
        ] {
            for order in [[first, second], [second, first]] {
                let (mut graph, shared, _) = create_source_target_graph();
                for kind in order {
                    let edge = graph.add_dependency_edge(graph.root_index, "source", "*", kind);
                    graph.mark_dependency_resolved(edge, shared);
                }
                compute_node_types(&mut graph);
                let node = graph.get_node(shared).unwrap();
                assert_eq!(node.is_dev, expected == Dev);
                assert_eq!(node.is_optional, expected == Optional);
                assert_eq!(node.is_prod, expected == Prod);
                assert!(!node.is_dev_optional && !node.is_peer);
            }
        }
    }

    #[test]
    fn required_peer_dominates_optional_peer_regardless_of_edge_order() {
        for optional_first in [false, true] {
            let optional = serde_json::from_value(serde_json::json!({
                "name":"consumer", "version":"1.0.0",
                "peerDependenciesMeta":{"native":{"optional":true}}
            }))
            .unwrap();
            let required = PackageJson::new("required", "1.0.0");
            let (root, app) = if optional_first {
                (optional, required)
            } else {
                (required, optional)
            };
            let mut graph = DependencyGraph::from_package_json(PathBuf::from("."), root);
            let app = graph.add_node(PackageNode::workspace_from_package_json(
                PathBuf::from("packages/app"),
                app,
            ));
            let native = graph.add_node(PackageNode::from_version_manifest(
                "native".to_string(),
                PathBuf::from("node_modules/native"),
                Arc::new(create_version_manifest("native", "1.0.0")),
            ));
            for from in [graph.root_index, app] {
                let edge = graph.add_dependency_edge(from, "native", "*", EdgeType::Peer);
                graph.mark_dependency_resolved(edge, native);
            }
            compute_node_types(&mut graph);
            let node = graph.get_node(native).unwrap();
            assert!(
                !node.is_prod && !node.is_dev && node.is_peer && !node.is_optional,
                "{node:?}"
            );
        }
    }

    #[test]
    fn required_dev_dominates_optional_regardless_of_edge_order() {
        // Both direct importer Dev edges and transitive required-dev Prod edges
        // must produce `(dev=true, optional=false)` regardless of whether the
        // optional edge or the required-dev edge is processed first.
        for reverse in [false, true] {
            let root_pkg = PackageJson::new("root", "1.0.0");
            let mut graph = DependencyGraph::from_package_json(PathBuf::from("."), root_pkg);
            let root = graph.root_index;

            let dev_tool = graph.add_node(PackageNode::from_version_manifest(
                "dev-tool".to_string(),
                PathBuf::from("node_modules/dev-tool"),
                Arc::new(create_version_manifest("dev-tool", "1.0.0")),
            ));
            let dev_opt_holder = graph.add_node(PackageNode::from_version_manifest(
                "dev-opt-holder".to_string(),
                PathBuf::from("node_modules/dev-opt-holder"),
                Arc::new(create_version_manifest("dev-opt-holder", "1.0.0")),
            ));
            let shared_direct = graph.add_node(PackageNode::from_version_manifest(
                "shared-direct".to_string(),
                PathBuf::from("node_modules/shared-direct"),
                Arc::new(create_version_manifest("shared-direct", "1.0.0")),
            ));
            let shared_transitive = graph.add_node(PackageNode::from_version_manifest(
                "shared-transitive".to_string(),
                PathBuf::from("node_modules/shared-transitive"),
                Arc::new(create_version_manifest("shared-transitive", "1.0.0")),
            ));

            graph.get_node_mut(dev_tool).unwrap().is_dev = true;
            graph.get_node_mut(dev_opt_holder).unwrap().is_dev = true;

            if reverse {
                update_node_type_from_edge(
                    &mut graph,
                    dev_opt_holder,
                    shared_direct,
                    &EdgeType::Optional,
                );
                update_node_type_from_edge(&mut graph, root, shared_direct, &EdgeType::Dev);

                update_node_type_from_edge(
                    &mut graph,
                    dev_opt_holder,
                    shared_transitive,
                    &EdgeType::Optional,
                );
                update_node_type_from_edge(
                    &mut graph,
                    dev_tool,
                    shared_transitive,
                    &EdgeType::Prod,
                );
            } else {
                update_node_type_from_edge(&mut graph, root, shared_direct, &EdgeType::Dev);
                update_node_type_from_edge(
                    &mut graph,
                    dev_opt_holder,
                    shared_direct,
                    &EdgeType::Optional,
                );

                update_node_type_from_edge(
                    &mut graph,
                    dev_tool,
                    shared_transitive,
                    &EdgeType::Prod,
                );
                update_node_type_from_edge(
                    &mut graph,
                    dev_opt_holder,
                    shared_transitive,
                    &EdgeType::Optional,
                );
            }

            let d = graph.get_node(shared_direct).unwrap();
            assert!(
                !d.is_prod && d.is_dev && !d.is_optional,
                "reverse={reverse}"
            );

            let t = graph.get_node(shared_transitive).unwrap();
            assert!(
                !t.is_prod && t.is_dev && !t.is_optional,
                "reverse={reverse}"
            );
        }
    }
}
