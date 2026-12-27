use rustc_hash::{FxHashMap, FxHashSet};
use swc_core::{
    atoms::Atom,
    common::{DUMMY_SP, EqIgnoreSpan, Spanned},
    ecma::{
        ast::{
            ArrayLit, ComputedPropName, Decl, Expr, FunctionBody, Id, Ident, Lit, MemberExpr,
            MemberProp, Stmt, VarDecl, VarDeclKind, VarDeclarator,
        },
        utils::{StmtLikeInjector, private_ident},
        visit::{Visit, VisitMut, VisitMutWith, VisitWith},
    },
};
use turbopack_ecmascript::runtime_functions::TURBOPACK_IMPORT;

// A six-byte property costs seven bytes after dot conversion. Eight uses
// save 24 bytes even with a two-letter local, covering its declaration.
const MIN_KEY_BYTES: usize = 6;
const MIN_USES: usize = 8;

/// Share repeated import *keys*, never imported values. Reading ns[key] at each
/// use preserves live bindings, external getters, evaluation order and receivers.
pub(super) fn share_import_keys(table: &mut ArrayLit) -> bool {
    let mut changed = false;
    for entry in table.elems.iter_mut().flatten() {
        if let Expr::Arrow(arrow) = entry.expr.unwrap_parens_mut()
            && let Some(context) = arrow.params.first().and_then(|p| p.as_ident())
            && let Some(body) = arrow.body.as_mut_function_body()
            && body.stmts.first().is_some_and(Stmt::is_use_strict)
        {
            changed |= share_in_factory(body, &context.id);
        }
    }
    changed
}

fn share_in_factory(body: &mut FunctionBody, context: &Ident) -> bool {
    // Scope hoisting creates additional top-level aliases of the same namespace.
    let mut imports = FxHashSet::default();
    for stmt in &body.stmts {
        let Stmt::Decl(Decl::Var(var)) = stmt else {
            continue;
        };
        for decl in &var.decls {
            let (Some(name), Some(init)) = (decl.name.as_ident(), decl.init.as_deref()) else {
                continue;
            };
            let namespace = match init {
                Expr::Call(call) => call
                    .callee
                    .as_expr()
                    .and_then(|e| e.as_member())
                    .is_some_and(|member| {
                        member.prop.is_ident_with(TURBOPACK_IMPORT.shortcut)
                            && member
                                .obj
                                .as_ident()
                                .is_some_and(|id| id.eq_ignore_span(context))
                    }),
                Expr::Ident(id) => imports.contains(&id.to_id()),
                _ => false,
            };
            if namespace {
                imports.insert(name.id.to_id());
            }
        }
    }
    if imports.is_empty() {
        return false;
    }

    let mut keys = ImportKeys {
        imports,
        counts: FxHashMap::default(),
        aliases: FxHashMap::default(),
    };
    body.visit_with(&mut keys);
    let mut repeated: Vec<_> = keys
        .counts
        .iter()
        .filter(|(_, count)| **count >= MIN_USES)
        .collect();
    if repeated.is_empty() {
        return false;
    }
    // Keep insertion order deterministic and give hot keys shorter names.
    repeated.sort_unstable_by_key(|(key, count)| (std::cmp::Reverse(**count), *key));
    let mut decls = Vec::with_capacity(repeated.len());
    for (key, _) in repeated {
        let local = private_ident!("__utoo_import_key__");
        keys.aliases.insert(key.clone(), local.clone());
        decls.push(VarDeclarator {
            span: DUMMY_SP,
            name: local.into(),
            init: Some(Box::new(Expr::Lit(Lit::Str(key.clone().into())))),
            definite: false,
        });
    }
    body.visit_mut_with(&mut keys);
    body.stmts.prepend_stmt(
        VarDecl {
            kind: VarDeclKind::Const,
            decls,
            ..Default::default()
        }
        .into(),
    );
    true
}

struct ImportKeys {
    imports: FxHashSet<Id>,
    counts: FxHashMap<Atom, usize>,
    aliases: FxHashMap<Atom, Ident>,
}

impl ImportKeys {
    fn namespace_key<'a>(&self, member: &'a MemberExpr) -> Option<&'a Atom> {
        let MemberProp::Computed(prop) = &member.prop else {
            return None;
        };
        let Expr::Lit(Lit::Str(prop)) = &*prop.expr else {
            return None;
        };
        let key = prop.value.as_atom()?;
        self.imports
            .contains(&member.obj.as_ident()?.to_id())
            .then_some(key)
    }

    fn key<'a>(&self, member: &'a MemberExpr) -> Option<&'a Atom> {
        // Generated imports use ns["name"]. A default import used as an
        // object also emits ns["default"].name, e.g. classic JSX calls.
        let key = match &member.prop {
            MemberProp::Ident(prop)
                if self.namespace_key(member.obj.as_member()?)? == "default" =>
            {
                &prop.sym
            }
            _ => self.namespace_key(member)?,
        };
        (key.len() >= MIN_KEY_BYTES).then_some(key)
    }
}

impl Visit for ImportKeys {
    fn visit_member_expr(&mut self, member: &MemberExpr) {
        if let Some(key) = self.key(member) {
            *self.counts.entry(key.clone()).or_default() += 1;
        }
        member.visit_children_with(self);
    }
}

impl VisitMut for ImportKeys {
    fn visit_mut_member_expr(&mut self, member: &mut MemberExpr) {
        if let Some(local) = self.key(member).and_then(|key| self.aliases.get(key)) {
            let span = member.prop.span();
            member.prop = MemberProp::Computed(ComputedPropName {
                span,
                expr: Box::new(Expr::Ident(Ident {
                    span,
                    ..local.clone()
                })),
            });
        }
        member.visit_mut_children_with(self);
    }
}
