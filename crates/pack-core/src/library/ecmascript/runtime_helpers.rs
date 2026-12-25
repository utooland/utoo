use rustc_hash::FxHashSet;
use swc_core::{
    atoms::Atom,
    common::EqIgnoreSpan,
    ecma::{
        ast::{
            ArrayLit, AssignOp, Expr, FunctionBody, Ident, Lit, MemberExpr, MemberProp, Program,
            Stmt,
        },
        visit::{Visit, VisitWith},
    },
};
use turbopack_ecmascript::runtime_functions::{
    TURBOPACK_ASYNC_LOADER, TURBOPACK_DYNAMIC, TURBOPACK_ESM, TURBOPACK_ESM_REEXPORT,
    TURBOPACK_EXPORT_NAMESPACE, TURBOPACK_EXPORT_URL, TURBOPACK_EXPORT_VALUE,
    TURBOPACK_EXTERNAL_NAMESPACE, TURBOPACK_IMPORT, TURBOPACK_LOAD_SCRIPT,
    TURBOPACK_MODULE_CONTEXT, TURBOPACK_PUBLIC_PATH, TURBOPACK_REQUIRE, TURBOPACK_REQUIRE_REAL,
    TURBOPACK_REQUIRE_STUB, TURBOPACK_RESOLVE_FILE_URL,
};

/// A standalone library contains every factory that can read the runtime context. Remove
/// only the unused, factory-facing registrations and let SWC eliminate their implementations.
/// Runtime-internal dependencies (e.g. the module cache on `this.c`) must stay intact.
pub(super) fn prune_unused_helpers(program: &mut Program) -> bool {
    let Some((runtime, table)) = library_parts(program) else {
        return false;
    };
    let Some(used) = used_helpers(table) else {
        return false;
    };

    let optional = [
        TURBOPACK_ASYNC_LOADER,
        TURBOPACK_DYNAMIC,
        TURBOPACK_ESM,
        TURBOPACK_ESM_REEXPORT,
        TURBOPACK_EXPORT_NAMESPACE,
        TURBOPACK_EXPORT_URL,
        TURBOPACK_EXPORT_VALUE,
        TURBOPACK_EXTERNAL_NAMESPACE,
        TURBOPACK_IMPORT,
        TURBOPACK_LOAD_SCRIPT,
        TURBOPACK_MODULE_CONTEXT,
        TURBOPACK_PUBLIC_PATH,
        TURBOPACK_REQUIRE,
        TURBOPACK_REQUIRE_REAL,
        TURBOPACK_REQUIRE_STUB,
        TURBOPACK_RESOLVE_FILE_URL,
    ];
    let before = runtime.stmts.len();
    runtime.stmts.retain(|stmt| {
        if let Stmt::Expr(stmt) = stmt
            && let Expr::Assign(assign) = &*stmt.expr
            && assign.op == AssignOp::Assign
            && assign.right.is_ident()
            && let Some(member) = assign.left.as_simple().and_then(|lhs| lhs.as_member())
            && member.obj.is_ident_ref_to("contextPrototype")
            && let MemberProp::Ident(prop) = &member.prop
            && optional.iter().any(|helper| prop.sym == helper.shortcut)
        {
            return used.contains(&prop.sym);
        }
        true
    });
    runtime.stmts.len() != before
}

/// Match the two registrations emitted by EcmascriptLibraryEvaluateChunk. A different
/// layout could contain more factories, so leave unrecognized output alone.
fn library_parts(program: &mut Program) -> Option<(&mut FunctionBody, &ArrayLit)> {
    let [Stmt::Expr(statement)] = &mut program.as_mut_script()?.body[..] else {
        return None;
    };
    let call = statement.expr.as_mut_call()?;
    let wrapper = call
        .callee
        .as_mut_expr()?
        .unwrap_parens_mut()
        .as_mut_arrow()?;
    let [arg] = &call.args[..] else {
        return None;
    };
    let [Some(table), Some(bootstrap)] = &arg.expr.as_array()?.elems[..] else {
        return None;
    };
    let [_, Some(params)] = &bootstrap.expr.as_array()?.elems[..] else {
        return None;
    };
    params.expr.as_object()?;
    Some((wrapper.body.as_mut_function_body()?, table.expr.as_array()?))
}

fn used_helpers(table: &ArrayLit) -> Option<FxHashSet<Atom>> {
    let mut used = FxHashSet::default();
    for entry in &table.elems {
        let entry = entry.as_ref()?;
        let (param, body, has_arguments) = match entry.expr.unwrap_parens() {
            // The path, module ids and additional ids of concatenated modules.
            Expr::Lit(Lit::Str(_) | Lit::Num(_)) => continue,
            Expr::Arrow(arrow) if arrow.params.iter().all(|p| p.is_ident()) => {
                (arrow.params.first()?, arrow.body.as_function_body()?, false)
            }
            Expr::Fn(f) if f.function.params.iter().all(|p| p.pat.is_ident()) => (
                &f.function.params.first()?.pat,
                f.function.body.as_ref()?,
                true,
            ),
            _ => return None,
        };
        let mut usage = ContextUsage {
            context: &param.as_ident()?.id,
            used: &mut used,
            has_arguments,
            escapes: false,
        };
        body.visit_with(&mut usage);
        if usage.escapes {
            return None;
        }
    }
    Some(used)
}

struct ContextUsage<'a> {
    context: &'a Ident,
    used: &'a mut FxHashSet<Atom>,
    has_arguments: bool,
    escapes: bool,
}

impl Visit for ContextUsage<'_> {
    fn visit_member_expr(&mut self, member: &MemberExpr) {
        // Generated helpers use one-letter keys. Longer names such as __proto__
        // can expose the whole prototype and must fall through to visit_ident.
        if let Expr::Ident(obj) = &*member.obj
            && obj.eq_ignore_span(self.context)
            && let MemberProp::Ident(prop) = &member.prop
            && prop.sym.len() == 1
        {
            self.used.insert(prop.sym.clone());
            return;
        }
        member.visit_children_with(self);
    }

    fn visit_ident(&mut self, ident: &Ident) {
        // A computed access, alias or direct eval can observe any helper. Function
        // factories (unlike arrows) also expose the context through arguments[0].
        if ident.eq_ignore_span(self.context)
            || ident.sym == "eval"
            || (self.has_arguments && ident.sym == "arguments")
        {
            self.escapes = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use swc_core::{
        common::{BytePos, GLOBALS, Mark},
        ecma::{
            parser::{Parser, StringInput},
            transforms::base::resolver,
        },
    };

    fn pruned(factories: &str) -> bool {
        let source = format!(
            r#"((chunks) => {{
                contextPrototype.c = moduleCache;
                contextPrototype.f = moduleContextFactory;
            }})([["main.js", 1, {factories}], ["main.js", {{runtimeModuleIds: [1]}}]]);"#
        );
        GLOBALS.set(&Default::default(), || {
            let input = StringInput::new(&source, BytePos(1), BytePos(1 + source.len() as u32));
            let mut program = Parser::new(Default::default(), input, None)
                .parse_program()
                .unwrap();
            program.mutate(resolver(Mark::new(), Mark::new(), false));
            prune_unused_helpers(&mut program)
        })
    }

    #[test]
    fn checks_all_factories_and_respects_shadowing() {
        assert!(pruned("c => { function nested(c) { c.f() } c.s([]) }"));
        assert!(!pruned(
            "c => {}, 2, 3, function(c) { return () => c.f([]) }"
        ));
    }

    #[test]
    fn keeps_helpers_if_context_usage_is_not_static() {
        for factory in [
            "c => { c[key]() }",
            "c => { pass(c) }",
            "c => { eval('c.f([])') }",
            "c => { inspect(c.__proto__) }",
            "function(c) { return arguments[0] }",
            "unknownFactory",
        ] {
            assert!(!pruned(factory), "{factory}");
        }
    }
}
