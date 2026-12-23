//! Dependency edge management for the dependency graph.

use std::collections::HashMap;

use petgraph::graph::{EdgeIndex, NodeIndex};

use crate::model::graph::{DependencyGraph, DependencyLookup};
use crate::model::manifest::CoreVersionManifest;
use crate::model::node::{DevDeps, EdgeType, PeerDeps};
use crate::model::package_json::PackageJson;
use crate::spec::{Catalogs, resolve_catalog_spec};

/// Represents an unresolved dependency edge extracted from the graph.
#[derive(Debug, Clone)]
pub struct DependencyEdgeInfo {
    pub edge_id: EdgeIndex,
    pub name: String,
    pub spec: String,
    pub edge_type: EdgeType,
}

/// Collect unresolved dependencies that may introduce packages. Optional peers
/// wait until the ordinary dependency tree is complete.
pub fn collect_unresolved_edges(
    graph: &DependencyGraph,
    node_index: NodeIndex,
) -> Vec<DependencyEdgeInfo> {
    graph
        .get_dependency_edges(node_index)
        .into_iter()
        .filter(|(_, dep)| !dep.valid && !dep.optional_peer)
        .map(|(edge_id, dep)| DependencyEdgeInfo {
            edge_id,
            name: dep.name.clone(),
            spec: dep.spec.clone(),
            edge_type: dep.edge_type,
        })
        .collect()
}

/// Resolve optional peers only when their supplier is already in the live tree.
/// Waiting until ordinary dependencies settle also covers suppliers discovered
/// at a deeper BFS level and avoids reviving orphaned lockfile entries.
pub(crate) fn collect_optional_peer_edges(
    graph: &DependencyGraph,
) -> Vec<(NodeIndex, DependencyEdgeInfo)> {
    let reachable = graph.reachable_nodes();
    let mut pending = Vec::new();
    for from in graph.graph.node_indices().filter(|n| reachable.contains(n)) {
        for (edge_id, dep) in graph.get_dependency_edges(from) {
            if !dep.valid
                && dep.optional_peer
                && let DependencyLookup::Found(target) = graph.lookup_dependency(from, &dep.name)
                && reachable.contains(&target)
            {
                pending.push((
                    from,
                    DependencyEdgeInfo {
                        edge_id,
                        name: dep.name.clone(),
                        spec: dep.spec.clone(),
                        edge_type: dep.edge_type,
                    },
                ));
            }
        }
    }
    pending
}

#[inline]
fn iter_deps<F>(deps: Option<&HashMap<String, String>>, edge_type: EdgeType, f: &mut F)
where
    F: FnMut(EdgeType, &str, &str),
{
    if let Some(deps) = deps {
        for (name, spec) in deps {
            f(edge_type, name, spec);
        }
    }
}

/// An optional declaration overrides the production spec in this manifest only.
/// Registry metadata can also duplicate optional packages in dependencies.
fn iter_prod_deps(
    deps: Option<&HashMap<String, String>>,
    optional: Option<&HashMap<String, String>>,
    f: &mut impl FnMut(EdgeType, &str, &str),
) {
    for (name, spec) in deps.into_iter().flatten() {
        if !optional.is_some_and(|deps| deps.contains_key(name)) {
            f(EdgeType::Prod, name, spec);
        }
    }
}

/// Trait for types that can provide dependency information.
pub trait DependencySource {
    fn for_each_dep<F>(&self, peer_deps: PeerDeps, dev_deps: DevDeps, callback: F)
    where
        F: FnMut(EdgeType, &str, &str);
}

impl DependencySource for PackageJson {
    fn for_each_dep<F>(&self, peer_deps: PeerDeps, dev_deps: DevDeps, mut f: F)
    where
        F: FnMut(EdgeType, &str, &str),
    {
        iter_prod_deps(
            self.dependencies.as_ref(),
            self.optional_dependencies.as_ref(),
            &mut f,
        );
        if dev_deps == DevDeps::Include {
            iter_deps(self.dev_dependencies.as_ref(), EdgeType::Dev, &mut f);
        }
        if peer_deps == PeerDeps::Include {
            iter_deps(self.peer_dependencies.as_ref(), EdgeType::Peer, &mut f);
        }
        iter_deps(
            self.optional_dependencies.as_ref(),
            EdgeType::Optional,
            &mut f,
        );
    }
}

impl DependencySource for CoreVersionManifest {
    fn for_each_dep<F>(&self, peer_deps: PeerDeps, dev_deps: DevDeps, mut f: F)
    where
        F: FnMut(EdgeType, &str, &str),
    {
        iter_prod_deps(
            self.dependencies.as_ref(),
            self.optional_dependencies.as_ref(),
            &mut f,
        );
        if dev_deps == DevDeps::Include {
            iter_deps(self.dev_dependencies.as_ref(), EdgeType::Dev, &mut f);
        }
        if peer_deps == PeerDeps::Include {
            iter_deps(self.peer_dependencies.as_ref(), EdgeType::Peer, &mut f);
        }
        iter_deps(
            self.optional_dependencies.as_ref(),
            EdgeType::Optional,
            &mut f,
        );
    }
}

/// Context for creating dependency edges.
pub struct EdgeContext<'a> {
    pub peer_deps: PeerDeps,
    pub dev_deps: DevDeps,
    pub catalogs: Option<&'a Catalogs>,
}

impl<'a> EdgeContext<'a> {
    pub fn new(peer_deps: PeerDeps, dev_deps: DevDeps) -> Self {
        Self {
            peer_deps,
            dev_deps,
            catalogs: None,
        }
    }

    pub fn with_catalogs(mut self, catalogs: &'a Catalogs) -> Self {
        self.catalogs = Some(catalogs);
        self
    }
}

/// Add dependency edges from any source that implements `DependencySource`.
///
/// `catalog:` specs are resolved to their concrete version range at edge
/// creation time (like `workspace:` specs), so downstream code sees only
/// registry-compatible specs.
pub fn add_edges_from<S: DependencySource>(
    graph: &mut DependencyGraph,
    node_index: NodeIndex,
    source: &S,
    ctx: &EdgeContext<'_>,
) {
    source.for_each_dep(ctx.peer_deps, ctx.dev_deps, |edge_type, name, spec| {
        let resolved = ctx
            .catalogs
            .and_then(|c| resolve_catalog_spec(name, spec, c))
            .unwrap_or(spec);
        graph.add_dependency_edge(node_index, name, resolved, edge_type);
    });
}
