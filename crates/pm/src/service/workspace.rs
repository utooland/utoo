use crate::helper::deps::{compute_topological_layers, find_cycle_groups};
use crate::helper::tree_builder::TreeBuilder;
use crate::util::cache::matches_pattern;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use utoo_ruborist::graph::EdgeType;

/// Normalized workspace selection.
///
/// Both `--workspace` (repeatable, supports globs) and `--workspaces` (all)
/// CLI inputs collapse into one of these variants. The service layer never
/// sees the raw flags.
#[derive(Debug, Clone)]
pub enum WorkspaceFilter {
    /// No workspace targeting; operate on the current cwd's package.
    Current,
    /// Operate on every workspace, ordered by the workspace topology.
    All,
    /// Operate on the listed workspaces (names, relative paths, or glob patterns).
    Selected(Vec<String>),
}

impl WorkspaceFilter {
    /// Build a filter from the two CLI flags. `--workspaces` (all) takes
    /// precedence; an empty `workspace` list means "current package".
    pub fn from_flags(workspace: Vec<String>, workspaces: bool) -> Self {
        if workspaces {
            Self::All
        } else if workspace.is_empty() {
            Self::Current
        } else {
            Self::Selected(workspace)
        }
    }
}

/// Outcome of resolving a [`WorkspaceFilter`] against the project on disk.
#[derive(Debug, Clone)]
pub enum ResolvedWorkspaces {
    /// Operate on the current cwd's package only.
    Current,
    /// Operate on the given topological layers (each inner Vec runs concurrently).
    /// Includes a name→path map so callers skip redundant workspace discovery.
    Layers {
        layers: Vec<Vec<String>>,
        paths: HashMap<String, PathBuf>,
    },
}

/// Policy for private workspace members when resolving ordered roots.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrivateMemberPolicy {
    /// Include workspace members with `"private": true`.
    Include,
    /// Exclude workspace members with `"private": true`.
    Skip,
}

/// Ordered workspace member roots resolved from a [`WorkspaceFilter`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrderedWorkspaceRoots {
    /// Operate on the current/root package (no workspace members or `Current` filter).
    Current,
    /// Workspace member directories ordered so dependencies come before dependents.
    Members(Vec<PathBuf>),
}

/// Discovered workspace graph prior to topological cycle checking.
struct WorkspaceGraph {
    nodes: Vec<WorkspaceNode>,
    edges: Vec<WorkspaceEdge>,
    private_names: HashSet<String>,
}

/// Workspace dependency edge
#[derive(Debug, Clone)]
pub struct WorkspaceEdge {
    pub from: String,
    pub to: String,
    pub edge_type: EdgeType,
}

/// Workspace node information
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceNode {
    pub name: String,
    pub path: PathBuf,
}

/// Workspace topology information
#[derive(Debug, Clone)]
pub struct WorkspaceTopology {
    pub edges: Vec<WorkspaceEdge>,
    pub topology: Vec<Vec<String>>,
    pub nodes: Vec<WorkspaceNode>,
}

/// Service for workspace operations
pub struct WorkspaceService;

impl WorkspaceService {
    /// Discover workspace nodes, inter-workspace edges, and private member flags
    /// without running topological cycle validation yet.
    async fn discover_workspace_graph(cwd: &Path) -> Result<WorkspaceGraph> {
        let mut builder = TreeBuilder::new(cwd);
        builder.build_workspace_tree().await?;

        let Some(graph) = &builder.ideal_tree else {
            return Ok(WorkspaceGraph {
                nodes: Vec::new(),
                edges: Vec::new(),
                private_names: HashSet::new(),
            });
        };

        // Get all workspace nodes (excluding links)
        let workspace_nodes = graph.get_workspace_nodes();

        let mut nodes = Vec::with_capacity(workspace_nodes.len());
        let mut edges = Vec::new();
        let mut workspace_names = HashSet::with_capacity(workspace_nodes.len());
        let mut private_names = HashSet::new();

        for node_idx in &workspace_nodes {
            let node = graph
                .get_node(*node_idx)
                .expect("workspace node index must be valid");
            let name = node.name.clone();

            if node.manifest.is_private() {
                private_names.insert(name.clone());
            }

            workspace_names.insert(name.clone());
            nodes.push(WorkspaceNode {
                name,
                path: node
                    .path
                    .strip_prefix(cwd)
                    .unwrap_or(&node.path)
                    .to_path_buf(),
            });
        }

        // Collect dependency edges between workspaces
        for (i, node_idx) in workspace_nodes.iter().enumerate() {
            let node_name = &nodes[i].name;

            for (_, dep) in graph.get_dependency_edges(*node_idx) {
                if !dep.valid {
                    continue;
                }
                let Some(target_idx) = dep.to else {
                    continue;
                };
                let target_node = graph
                    .get_node(target_idx)
                    .expect("target node index must be valid");
                if workspace_names.contains(&target_node.name) {
                    edges.push(WorkspaceEdge {
                        from: target_node.name.clone(),
                        to: node_name.clone(),
                        edge_type: dep.edge_type,
                    });
                }
            }
        }

        Ok(WorkspaceGraph {
            nodes,
            edges,
            private_names,
        })
    }

    /// Build workspace topology by analyzing dependencies between workspaces
    pub async fn build_workspace_topology(cwd: &Path) -> Result<WorkspaceTopology> {
        let graph = Self::discover_workspace_graph(cwd).await?;
        let node_list: Vec<String> = graph.nodes.iter().map(|n| n.name.clone()).collect();
        let topology = compute_layers(&node_list, &graph.edges)?;

        Ok(WorkspaceTopology {
            edges: graph.edges,
            topology,
            nodes: graph.nodes,
        })
    }

    /// Resolve a workspace filter into the layers we will operate on.
    ///
    /// - `Current` → no targeting.
    /// - `All` → full project topology.
    /// - `Selected` → match each entry (name / relative path / glob) against
    ///   the discovered workspace nodes, then compute layers on the relevant
    ///   subgraph so dependency order is preserved while unrelated workspace
    ///   cycles do not block the selection.
    pub async fn resolve_layers(cwd: &Path, filter: WorkspaceFilter) -> Result<ResolvedWorkspaces> {
        match filter {
            WorkspaceFilter::Current => Ok(ResolvedWorkspaces::Current),
            WorkspaceFilter::All | WorkspaceFilter::Selected(_) => {
                let graph = Self::discover_workspace_graph(cwd).await?;
                if graph.nodes.is_empty() && matches!(filter, WorkspaceFilter::All) {
                    return Ok(ResolvedWorkspaces::Current);
                }

                // Build name→absolute-path map from discovered workspace nodes.
                let paths: HashMap<String, PathBuf> = graph
                    .nodes
                    .iter()
                    .map(|n| (n.name.clone(), cwd.join(&n.path)))
                    .collect();

                let layers = match filter {
                    WorkspaceFilter::All => {
                        let node_list: Vec<String> =
                            graph.nodes.iter().map(|n| n.name.clone()).collect();
                        compute_layers(&node_list, &graph.edges)?
                    }
                    WorkspaceFilter::Selected(ref filters) => {
                        let selected = expand_filters(&graph.nodes, filters)?;
                        resolve_subset_layers(&graph, &selected)?
                    }
                    WorkspaceFilter::Current => unreachable!(),
                };

                Ok(ResolvedWorkspaces::Layers { layers, paths })
            }
        }
    }

    /// Resolve workspace member directories in topological order (dependencies
    /// before dependents), honoring [`PrivateMemberPolicy`] before cycle
    /// checking so unrelated skipped/private cycles do not block the command.
    pub async fn resolve_ordered_roots(
        root: &Path,
        filter: WorkspaceFilter,
        private_policy: PrivateMemberPolicy,
    ) -> Result<OrderedWorkspaceRoots> {
        match filter {
            WorkspaceFilter::Current => Ok(OrderedWorkspaceRoots::Current),
            WorkspaceFilter::All | WorkspaceFilter::Selected(_) => {
                let graph = Self::discover_workspace_graph(root).await?;
                if graph.nodes.is_empty() && matches!(filter, WorkspaceFilter::All) {
                    return Ok(OrderedWorkspaceRoots::Current);
                }

                let mut kept = match filter {
                    WorkspaceFilter::All => graph
                        .nodes
                        .iter()
                        .map(|n| n.name.clone())
                        .collect::<BTreeSet<_>>(),
                    WorkspaceFilter::Selected(ref filters) => {
                        expand_filters(&graph.nodes, filters)?
                    }
                    WorkspaceFilter::Current => unreachable!(),
                };

                if private_policy == PrivateMemberPolicy::Skip {
                    kept.retain(|name| !graph.private_names.contains(name));
                }

                if kept.is_empty() {
                    return Ok(OrderedWorkspaceRoots::Members(Vec::new()));
                }

                let layers = resolve_subset_layers(&graph, &kept)?;
                let paths: HashMap<&str, PathBuf> = graph
                    .nodes
                    .iter()
                    .map(|n| (n.name.as_str(), root.join(&n.path)))
                    .collect();

                let roots = layers
                    .into_iter()
                    .flatten()
                    .filter_map(|name| paths.get(name.as_str()).cloned())
                    .collect();

                Ok(OrderedWorkspaceRoots::Members(roots))
            }
        }
    }

    /// Build workspace topology and generate the typed `workspace.json` output.
    pub async fn build_workspace_json(cwd: &Path) -> Result<WorkspaceJson> {
        let topology = Self::build_workspace_topology(cwd).await?;
        Ok(WorkspaceJson {
            node_list: topology.nodes,
            edges: topology
                .edges
                .into_iter()
                .map(|edge| [edge.from, edge.to])
                .collect(),
            topology: topology.topology,
        })
    }
}

/// On-disk `workspace.json`: the workspace dependency graph as node list,
/// `[from, to]` edge pairs, and topological layers. Field declaration order
/// is the serialized key order.
#[derive(Debug, Serialize)]
pub struct WorkspaceJson {
    #[serde(rename = "nodeList")]
    pub node_list: Vec<WorkspaceNode>,
    pub edges: Vec<[String; 2]>,
    pub topology: Vec<Vec<String>>,
}

/// Expand user-provided workspace filters into a deduplicated set of
/// canonical workspace names.
///
/// Each filter is matched against the workspace name and its project-relative
/// path via [`matches_pattern`], which handles both literal equality and the
/// `*` glob forms supported elsewhere in the codebase (e.g. `packages/*`).
fn expand_filters(nodes: &[WorkspaceNode], filters: &[String]) -> Result<BTreeSet<String>> {
    // Stringify each node's relative path once instead of per filter.
    let node_paths: Vec<(&str, String)> = nodes
        .iter()
        .map(|n| (n.name.as_str(), n.path.to_string_lossy().replace('\\', "/")))
        .collect();

    let mut selected = BTreeSet::new();
    for filter in filters {
        let path_filter = filter.replace('\\', "/");
        let mut matched = false;
        for (name, path) in &node_paths {
            if matches_pattern(name, filter) || matches_pattern(path, &path_filter) {
                selected.insert((*name).to_string());
                matched = true;
            }
        }
        if !matched {
            anyhow::bail!("Workspace filter '{filter}' did not match any workspace");
        }
    }

    Ok(selected)
}

/// Compute topological layers for `node_list` and `edges`, falling back to
/// dropping intra-SCC dev edges if a cycle is detected.
fn compute_layers(node_list: &[String], edges: &[WorkspaceEdge]) -> Result<Vec<Vec<String>>> {
    let all_pairs: Vec<_> = edges
        .iter()
        .map(|e| (e.from.as_str(), e.to.as_str()))
        .collect();
    let cycles = find_cycle_groups(node_list, &all_pairs);
    if cycles.is_empty() {
        compute_topological_layers(node_list, &all_pairs)
    } else {
        let mut node_to_group = HashMap::new();
        for (i, group) in cycles.iter().enumerate() {
            for name in group {
                node_to_group.insert(name.as_str(), i);
            }
        }
        let filtered: Vec<_> = edges
            .iter()
            .filter(|e| {
                !(e.edge_type == EdgeType::Dev
                    && node_to_group.contains_key(e.from.as_str())
                    && node_to_group.get(e.from.as_str()) == node_to_group.get(e.to.as_str()))
            })
            .map(|e| (e.from.as_str(), e.to.as_str()))
            .collect();
        compute_topological_layers(node_list, &filtered)
    }
}

/// Compute topological layers for a subset `kept` of `graph`.
///
/// Restricts cycle validation and sorting to nodes that lie on a path between
/// kept nodes (`forward_reachable(kept) ∩ backward_reachable(kept)`), which
/// preserves direct and transitive ordering among `kept` while ensuring
/// unrelated cycles outside the selection do not block it.
fn resolve_subset_layers(
    graph: &WorkspaceGraph,
    kept: &BTreeSet<String>,
) -> Result<Vec<Vec<String>>> {
    if kept.is_empty() {
        return Ok(Vec::new());
    }

    let mut forward: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut backward: HashMap<&str, Vec<&str>> = HashMap::new();
    for edge in &graph.edges {
        forward
            .entry(edge.from.as_str())
            .or_default()
            .push(edge.to.as_str());
        backward
            .entry(edge.to.as_str())
            .or_default()
            .push(edge.from.as_str());
    }

    let fwd = collect_reachable(kept, &forward);
    let bwd = collect_reachable(kept, &backward);
    let active: HashSet<&str> = fwd.intersection(&bwd).copied().collect();

    let active_nodes: Vec<String> = graph
        .nodes
        .iter()
        .filter(|n| active.contains(n.name.as_str()))
        .map(|n| n.name.clone())
        .collect();
    let active_edges: Vec<WorkspaceEdge> = graph
        .edges
        .iter()
        .filter(|e| active.contains(e.from.as_str()) && active.contains(e.to.as_str()))
        .cloned()
        .collect();

    let layers = compute_layers(&active_nodes, &active_edges)?;
    Ok(project_topology_layers(&layers, kept))
}

fn collect_reachable<'a>(
    seeds: &'a BTreeSet<String>,
    adjacency: &HashMap<&'a str, Vec<&'a str>>,
) -> HashSet<&'a str> {
    let mut visited: HashSet<&'a str> = seeds.iter().map(String::as_str).collect();
    let mut queue: VecDeque<&'a str> = visited.iter().copied().collect();
    while let Some(current) = queue.pop_front() {
        if let Some(neighbors) = adjacency.get(current) {
            for &next in neighbors {
                if visited.insert(next) {
                    queue.push_back(next);
                }
            }
        }
    }
    visited
}

/// Project the full workspace topology onto a selected subset, preserving
/// the original layer ordering and dropping empty layers.
fn project_topology_layers(
    topology: &[Vec<String>],
    selected: &BTreeSet<String>,
) -> Vec<Vec<String>> {
    topology
        .iter()
        .map(|layer| {
            layer
                .iter()
                .filter(|name| selected.contains(name.as_str()))
                .cloned()
                .collect::<Vec<_>>()
        })
        .filter(|layer| !layer.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    /// Create a two-workspace (A, B) mock structure with custom package.json content.
    fn create_mock_workspace_with(dir: &Path, a_json: &str, b_json: &str) {
        let a_dir = dir.join("A");
        let b_dir = dir.join("B");
        fs::create_dir_all(&a_dir).unwrap();
        fs::create_dir_all(&b_dir).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{
                "name": "root",
                "private": true,
                "workspaces": ["A", "B"]
            }"#,
        )
        .unwrap();
        fs::write(a_dir.join("package.json"), a_json).unwrap();
        fs::write(b_dir.join("package.json"), b_json).unwrap();
    }

    fn create_mock_workspace(dir: &Path) {
        create_mock_workspace_with(
            dir,
            r#"{"name":"A"}"#,
            r#"{"name":"B","dependencies":{"A":"*"}}"#,
        );
    }

    #[tokio::test]
    async fn test_dev_deps_cycle_falls_back() {
        // A devDepends on B, B devDepends on A — cycle via devDeps only.
        // Should fall back to omitting dev edges instead of erroring.
        let temp = tempdir().unwrap();
        create_mock_workspace_with(
            temp.path(),
            r#"{"name":"A","devDependencies":{"B":"*"}}"#,
            r#"{"name":"B","devDependencies":{"A":"*"}}"#,
        );
        let result = WorkspaceService::build_workspace_topology(temp.path()).await;
        assert!(result.is_ok(), "devDeps cycle should fall back, not error");
        let topo = result.unwrap();
        assert_eq!(topo.edges.len(), 2);
        // Fallback: no prod edges → no ordering constraints → single layer
        assert_eq!(topo.topology.len(), 1);
        assert_eq!(topo.topology[0].len(), 2);
    }

    #[tokio::test]
    async fn test_dev_deps_affect_ordering_when_no_cycle() {
        // A devDepends on B (no cycle) — devDep should still affect ordering
        let temp = tempdir().unwrap();
        create_mock_workspace_with(
            temp.path(),
            r#"{"name":"A","devDependencies":{"B":"*"}}"#,
            r#"{"name":"B"}"#,
        );
        let result = WorkspaceService::build_workspace_topology(temp.path()).await;
        assert!(result.is_ok());
        let topo = result.unwrap();
        // B first, then A (A devDepends on B → B should be built first)
        assert_eq!(topo.topology, vec![vec!["B"], vec!["A"]]);
    }

    #[tokio::test]
    async fn test_mixed_prod_and_dev_deps_cycle_falls_back() {
        // A prod→B, B dev→A — forms a cycle with all edges,
        // falls back to prod-only where only A→B remains
        let temp = tempdir().unwrap();
        create_mock_workspace_with(
            temp.path(),
            r#"{"name":"A","dependencies":{"B":"*"}}"#,
            r#"{"name":"B","devDependencies":{"A":"*"}}"#,
        );
        let result = WorkspaceService::build_workspace_topology(temp.path()).await;
        assert!(result.is_ok(), "mixed prod+dev cycle should fall back");
        let topo = result.unwrap();
        assert_eq!(topo.edges.len(), 2);
        // Fallback ordering: only prod edge (A depends on B) → B first
        assert_eq!(topo.topology.len(), 2);
    }

    #[tokio::test]
    async fn test_build_workspace_json_edges_order() {
        let temp = tempdir().unwrap();
        create_mock_workspace(temp.path());
        let result = WorkspaceService::build_workspace_json(temp.path()).await;
        println!("{result:?}");
        assert!(result.is_ok(), "build_workspace_json should succeed");
        let json = result.unwrap();
        // Edges should be [["A", "B"]], meaning B depends on A
        assert_eq!(json.edges.len(), 1);
        assert_eq!(json.edges[0], ["A".to_string(), "B".to_string()]);
    }

    #[tokio::test]
    async fn test_duplicate_workspace_names_fail_with_paths() {
        let temp = tempdir().unwrap();
        create_mock_workspace_with(
            temp.path(),
            r#"{"name":"duplicate"}"#,
            r#"{"name":"duplicate"}"#,
        );

        let error = WorkspaceService::build_workspace_topology(temp.path())
            .await
            .unwrap_err()
            .to_string();

        assert!(error.contains("EDUPLICATEWORKSPACE"));
        assert!(error.contains("`duplicate`"));
        assert!(error.contains("A/package.json"));
        assert!(error.contains("B/package.json"));
    }

    #[test]
    fn test_workspace_filter_from_flags() {
        assert!(matches!(
            WorkspaceFilter::from_flags(vec![], false),
            WorkspaceFilter::Current
        ));
        assert!(matches!(
            WorkspaceFilter::from_flags(vec![], true),
            WorkspaceFilter::All
        ));
        // --workspaces wins over --workspace
        assert!(matches!(
            WorkspaceFilter::from_flags(vec!["a".into()], true),
            WorkspaceFilter::All
        ));
        assert!(matches!(
            WorkspaceFilter::from_flags(vec!["a".into()], false),
            WorkspaceFilter::Selected(_)
        ));
    }

    #[test]
    fn test_project_topology_layers() {
        let topology = vec![
            vec!["a".into(), "b".into()],
            vec!["c".into(), "d".into()],
            vec!["e".into()],
        ];
        let mut selected = BTreeSet::new();
        selected.insert("a".into());
        selected.insert("d".into());
        let projected = project_topology_layers(&topology, &selected);
        // Layer 1 keeps only "a", layer 2 only "d", layer 3 is dropped.
        assert_eq!(
            projected,
            vec![vec!["a".to_string()], vec!["d".to_string()]]
        );
    }

    #[test]
    fn test_project_topology_layers_drops_empty() {
        let topology = vec![
            vec!["a".into()],
            vec!["b".into(), "c".into()],
            vec!["d".into()],
        ];
        let mut selected = BTreeSet::new();
        selected.insert("c".into());
        let projected = project_topology_layers(&topology, &selected);
        // Only layer 2's "c" survives; layers 1 and 3 are dropped entirely.
        assert_eq!(projected, vec![vec!["c".to_string()]]);
    }

    #[test]
    fn workspace_path_globs_accept_native_separators_and_preserve_boundaries() {
        let nodes = vec![
            WorkspaceNode {
                name: "a".into(),
                path: PathBuf::from("packages").join("a"),
            },
            WorkspaceNode {
                name: "b".into(),
                path: PathBuf::from(r"packages\b"),
            },
            WorkspaceNode {
                name: "c".into(),
                path: PathBuf::from("packages-extra").join("c"),
            },
        ];
        for filter in ["packages/*", r"packages\*"] {
            let selected = expand_filters(&nodes, &[filter.into()]).unwrap();
            assert_eq!(selected, BTreeSet::from(["a".into(), "b".into()]));
        }
    }

    #[test]
    fn test_expand_filters_against_nodes() {
        let nodes = vec![
            WorkspaceNode {
                name: "@scope/a".into(),
                path: PathBuf::from("packages/a"),
            },
            WorkspaceNode {
                name: "@scope/b".into(),
                path: PathBuf::from("packages/b"),
            },
        ];

        // Match by name
        let by_name = expand_filters(&nodes, &["@scope/a".into()]).unwrap();
        assert!(by_name.contains("@scope/a"));
        assert_eq!(by_name.len(), 1);

        // Match by relative path
        let by_path = expand_filters(&nodes, &["packages/b".into()]).unwrap();
        assert!(by_path.contains("@scope/b"));
        assert_eq!(by_path.len(), 1);

        // Glob match
        let by_glob = expand_filters(&nodes, &["packages/*".into()]).unwrap();
        assert_eq!(by_glob.len(), 2);
        assert!(by_glob.contains("@scope/a"));
        assert!(by_glob.contains("@scope/b"));

        // Multiple filters dedupe
        let multi = expand_filters(&nodes, &["@scope/a".into(), "packages/a".into()]).unwrap();
        assert_eq!(multi.len(), 1);

        // No-match name errors
        assert!(expand_filters(&nodes, &["does-not-exist".into()]).is_err());
    }

    #[tokio::test]
    async fn test_resolve_layers_preserves_topology() {
        // B depends on A → expected layers: [[A], [B]]
        let dir = tempdir().unwrap();
        create_mock_workspace(dir.path());
        let root = dir.path();

        // Selecting both should preserve the layered topology
        let resolved = WorkspaceService::resolve_layers(
            root,
            WorkspaceFilter::Selected(vec!["A".into(), "B".into()]),
        )
        .await
        .unwrap();
        match resolved {
            ResolvedWorkspaces::Layers { layers, paths } => {
                assert_eq!(layers, vec![vec!["A".to_string()], vec!["B".to_string()]]);
                assert!(paths.contains_key("A"));
                assert!(paths.contains_key("B"));
            }
            _ => panic!("expected layered result"),
        }

        // Selecting only B should yield a single layer with just B
        let resolved =
            WorkspaceService::resolve_layers(root, WorkspaceFilter::Selected(vec!["B".into()]))
                .await
                .unwrap();
        match resolved {
            ResolvedWorkspaces::Layers { layers, .. } => {
                assert_eq!(layers, vec![vec!["B".to_string()]]);
            }
            _ => panic!("expected layered result"),
        }

        // Current filter -> Current outcome
        let resolved = WorkspaceService::resolve_layers(root, WorkspaceFilter::Current)
            .await
            .unwrap();
        assert!(matches!(resolved, ResolvedWorkspaces::Current));

        // All filter -> full topology layers
        let resolved = WorkspaceService::resolve_layers(root, WorkspaceFilter::All)
            .await
            .unwrap();
        match resolved {
            ResolvedWorkspaces::Layers { layers, .. } => {
                assert_eq!(layers, vec![vec!["A".to_string()], vec!["B".to_string()]]);
            }
            _ => panic!("expected layered result"),
        }
    }

    #[tokio::test]
    async fn test_unrelated_private_cycle_does_not_block_selected_or_publishable_roots() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::write(
            root.join("package.json"),
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        )
        .unwrap();

        for (rel, manifest) in [
            ("packages/a", r#"{"name":"pkg-a","version":"1.0.0"}"#),
            (
                "packages/mid",
                r#"{"name":"pkg-mid","version":"1.0.0","private":true,"dependencies":{"pkg-a":"*"}}"#,
            ),
            (
                "packages/b",
                r#"{"name":"pkg-b","version":"1.0.0","dependencies":{"pkg-mid":"*"}}"#,
            ),
            (
                "packages/x",
                r#"{"name":"priv-x","version":"1.0.0","private":true,"dependencies":{"priv-y":"*"}}"#,
            ),
            (
                "packages/y",
                r#"{"name":"priv-y","version":"1.0.0","private":true,"dependencies":{"priv-x":"*"}}"#,
            ),
        ] {
            let pkg_dir = root.join(rel);
            fs::create_dir_all(&pkg_dir).unwrap();
            fs::write(pkg_dir.join("package.json"), manifest).unwrap();
        }

        // Skipping private members ignores the unrelated private cycle (priv-x <-> priv-y)
        // while still preserving transitive dependency ordering pkg-a -> pkg-mid -> pkg-b.
        let ordered = WorkspaceService::resolve_ordered_roots(
            root,
            WorkspaceFilter::All,
            PrivateMemberPolicy::Skip,
        )
        .await
        .unwrap();
        assert_eq!(
            ordered,
            OrderedWorkspaceRoots::Members(vec![root.join("packages/a"), root.join("packages/b")])
        );

        // Selecting a single package via --filter also ignores the unrelated cycle.
        let selected = WorkspaceService::resolve_ordered_roots(
            root,
            WorkspaceFilter::Selected(vec!["pkg-a".into()]),
            PrivateMemberPolicy::Include,
        )
        .await
        .unwrap();
        assert_eq!(
            selected,
            OrderedWorkspaceRoots::Members(vec![root.join("packages/a")])
        );

        // Selecting the cyclic private packages themselves still detects the cycle.
        let cyclic = WorkspaceService::resolve_ordered_roots(
            root,
            WorkspaceFilter::Selected(vec!["priv-x".into(), "priv-y".into()]),
            PrivateMemberPolicy::Include,
        )
        .await;
        assert!(
            cyclic.is_err(),
            "expected cycle error when selecting priv-x and priv-y"
        );
    }
}
