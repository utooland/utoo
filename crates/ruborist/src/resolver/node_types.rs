//! Node dependency-type propagation (prod/dev/optional/peer).
//!
//! A self-contained graph-analysis pass with no coupling to resolution: the
//! BFS only builds graph structure, and this pass — run once after the tree
//! is complete — is the single source of truth for node types.

use std::collections::{HashSet, VecDeque};

use petgraph::graph::NodeIndex;

use crate::model::graph::DependencyGraph;
use crate::model::node::EdgeType;

/// Snapshot of node dependency flags to avoid borrowing conflicts.
#[derive(Debug, Clone, Copy)]
struct NodeFlags {
    is_importer: bool,
    is_prod: bool,
    is_dev: bool,
    is_optional: bool,
    is_peer: bool,
}

/// Update target node type based on source node and edge type.
///
/// This function propagates dependency types through the graph according to npm rules:
/// - Importer (root and workspace member) dependencies directly set the target node type
/// - Prod dependencies propagate through prod edges
/// - Dev/Optional flags propagate only when appropriate
///
/// Returns whether the target node's flags actually changed — the fixpoint uses
/// this to decide whether to re-queue the target, without a second `get_node`
/// read to diff (the mutable borrow here already has the before/after values).
pub fn update_node_type_from_edge(
    graph: &mut DependencyGraph,
    from_index: NodeIndex,
    to_index: NodeIndex,
    edge_type: &EdgeType,
) -> bool {
    update_node_type_from_resolved_edge(graph, from_index, to_index, edge_type, false)
}

fn update_node_type_from_resolved_edge(
    graph: &mut DependencyGraph,
    from_index: NodeIndex,
    to_index: NodeIndex,
    edge_type: &EdgeType,
    optional_peer: bool,
) -> bool {
    // Extract source node information to avoid borrowing conflicts
    let source_flags = {
        let from_node = graph
            .get_node(from_index)
            .expect("Source node must exist in graph");
        NodeFlags {
            is_importer: from_node.is_root() || from_node.is_workspace(),
            is_prod: from_node.is_prod,
            is_dev: from_node.is_dev,
            is_optional: from_node.is_optional,
            is_peer: from_node.is_peer,
        }
    };

    let to_node = graph
        .get_node_mut(to_index)
        .expect("Target node must exist in graph");
    let before = (
        to_node.is_prod,
        to_node.is_dev,
        to_node.is_optional,
        to_node.is_peer,
    );

    let target_is_required_dev = to_node.is_dev && !to_node.is_optional;
    let target_is_required_peer = to_node.is_peer && !to_node.is_optional;
    let source_is_required_dev = source_flags.is_dev && !source_flags.is_optional;
    let source_is_required_peer = source_flags.is_peer && !source_flags.is_optional;

    if optional_peer {
        // Optional peer edges opportunistically bind to a package supplied
        // elsewhere; they must not promote an optional package to required
        // prod, nor weaken a required prod/dev/peer dependency into optional.
        if !to_node.is_prod && !to_node.is_dev && !to_node.is_peer {
            to_node.is_optional = true;
        }
    } else if source_flags.is_importer {
        // Root and workspace member dependencies directly determine target type
        match edge_type {
            EdgeType::Prod => {
                to_node.is_prod = true;
                to_node.is_dev = false;
                to_node.is_optional = false;
                to_node.is_peer = false;
            }
            EdgeType::Dev => {
                if !to_node.is_prod {
                    to_node.is_dev = true;
                    to_node.is_optional = false;
                }
            }
            EdgeType::Optional => {
                if !to_node.is_prod && !to_node.is_dev && !target_is_required_peer {
                    to_node.is_optional = true;
                }
            }
            EdgeType::Peer => {
                if !to_node.is_prod && !to_node.is_dev {
                    to_node.is_peer = true;
                    to_node.is_optional = false;
                }
            }
        }
    } else if source_flags.is_prod && *edge_type != EdgeType::Optional {
        // Prod source with non-optional edge -> target becomes required prod
        to_node.is_prod = true;
        to_node.is_dev = false;
        to_node.is_optional = false;
        to_node.is_peer = false;
    } else if source_is_required_dev && *edge_type != EdgeType::Optional {
        // Required dev source with non-optional edge -> target becomes required dev
        // (clears any earlier optional mark so traversal order cannot leave stale optional=true)
        if !to_node.is_prod {
            to_node.is_dev = true;
            to_node.is_optional = false;
        }
    } else if source_is_required_peer && *edge_type != EdgeType::Optional {
        // Required peer source with non-optional edge -> target becomes required peer
        if !to_node.is_prod && !to_node.is_dev {
            to_node.is_peer = true;
            to_node.is_optional = false;
        }
    } else if *edge_type == EdgeType::Optional || source_flags.is_optional {
        // Optional edge or optional/devOptional source -> target is optional
        // unless already required (prod, required dev, or required peer)
        if !to_node.is_prod && !target_is_required_dev && !target_is_required_peer {
            to_node.is_optional = true;
            if source_flags.is_dev {
                to_node.is_dev = true;
            }
        }
    } else if source_flags.is_peer && !to_node.is_prod && !to_node.is_dev {
        to_node.is_peer = true;
    }

    (
        to_node.is_prod,
        to_node.is_dev,
        to_node.is_optional,
        to_node.is_peer,
    ) != before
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
/// Termination relies on the type lattice being monotone: each node's flags only
/// move "up" (dev/optional/peer may be set once, then `is_prod` is absorbing —
/// once set it clears the others and the `!is_prod` guards freeze the node), so
/// every node changes O(1) times.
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

        // Snapshot resolved out-edges so we can mutate targets while iterating.
        let edges: Vec<(NodeIndex, EdgeType, bool)> = graph
            .get_dependency_edges(src)
            .into_iter()
            .filter_map(|(_, edge)| {
                edge.to
                    .filter(|_| edge.valid)
                    .map(|to| (to, edge.edge_type, edge.optional_peer))
            })
            .collect();

        for (to, edge_type, optional_peer) in edges {
            if update_node_type_from_resolved_edge(graph, src, to, &edge_type, optional_peer)
                && queued.insert(to)
            {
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
    use crate::model::graph::PackageNode;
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
        // dev+optional source (devOptional) with prod edge -> target is dev + optional
        let (mut graph, source_index, target_index) = create_source_target_graph();

        // Source is both dev and optional (devOptional package)
        graph.get_node_mut(source_index).unwrap().is_dev = true;
        graph.get_node_mut(source_index).unwrap().is_optional = true;

        update_node_type_from_edge(&mut graph, source_index, target_index, &EdgeType::Prod);

        let target = graph.get_node(target_index).unwrap();
        assert!(!target.is_prod, "should not be prod");
        assert!(
            target.is_dev,
            "should be dev (inherited from devOptional source)"
        );
        assert!(
            target.is_optional,
            "should be optional (inherited from devOptional source)"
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
    fn required_peer_dominates_optional_peer_regardless_of_edge_order() {
        for reverse in [false, true] {
            let root_pkg = PackageJson::new("root", "1.0.0");
            let mut graph = DependencyGraph::from_package_json(PathBuf::from("."), root_pkg);
            let root = graph.root_index;

            let lib = graph.add_node(PackageNode::from_version_manifest(
                "lib".to_string(),
                PathBuf::from("node_modules/lib"),
                Arc::new(create_version_manifest("lib", "1.0.0")),
            ));
            let native = graph.add_node(PackageNode::from_version_manifest(
                "native".to_string(),
                PathBuf::from("node_modules/native"),
                Arc::new(create_version_manifest("native", "1.0.0")),
            ));
            graph.get_node_mut(lib).unwrap().is_prod = true;

            if reverse {
                update_node_type_from_resolved_edge(&mut graph, lib, native, &EdgeType::Peer, true);
                update_node_type_from_resolved_edge(
                    &mut graph,
                    root,
                    native,
                    &EdgeType::Peer,
                    false,
                );
            } else {
                update_node_type_from_resolved_edge(
                    &mut graph,
                    root,
                    native,
                    &EdgeType::Peer,
                    false,
                );
                update_node_type_from_resolved_edge(&mut graph, lib, native, &EdgeType::Peer, true);
            }

            let node = graph.get_node(native).unwrap();
            assert!(
                !node.is_prod && !node.is_dev && node.is_peer && !node.is_optional,
                "reverse={reverse}: {node:?}"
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
