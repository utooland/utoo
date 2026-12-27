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
pub(super) fn optimize_standalone(program: &mut Program, share_import_keys: bool) -> bool {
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
    let shared_keys = share_import_keys && super::import_keys::share_import_keys(table);
    runtime.stmts.len() != before || shared_keys
}

/// Match the two registrations emitted by EcmascriptLibraryEvaluateChunk. A different
/// layout could contain more factories, so leave unrecognized output alone.
fn library_parts(program: &mut Program) -> Option<(&mut FunctionBody, &mut ArrayLit)> {
    let [Stmt::Expr(statement)] = &mut program.as_mut_script()?.body[..] else {
        return None;
    };
    let call = statement.expr.as_mut_call()?;
    let wrapper = call
        .callee
        .as_mut_expr()?
        .unwrap_parens_mut()
        .as_mut_arrow()?;
    let [arg] = &mut call.args[..] else {
        return None;
    };
    let [Some(table), Some(bootstrap)] = &mut arg.expr.as_mut_array()?.elems[..] else {
        return None;
    };
    let [_, Some(params)] = &bootstrap.expr.as_array()?.elems[..] else {
        return None;
    };
    params.expr.as_object()?;
    Some((
        wrapper.body.as_mut_function_body()?,
        table.expr.as_mut_array()?,
    ))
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

    fn optimized(factories: &str, share_import_keys: bool) -> bool {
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
            optimize_standalone(&mut program, share_import_keys)
        })
    }

    #[test]
    fn checks_all_factories_and_respects_shadowing() {
        assert!(optimized(
            "c => { function nested(c) { c.f() } c.s([]) }",
            false
        ));
        assert!(!optimized(
            "c => {}, 2, 3, function(c) { return () => c.f([]) }",
            false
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
            assert!(!optimized(factory, true), "{factory}");
        }
    }

    #[test]
    fn only_shares_frequent_static_import_keys_when_mangling() {
        // Use the only optional helper in the test runtime so that a change
        // here can only be due to sharing import keys.
        let factory = |reads: &str| {
            format!(r#"c => {{ "use strict"; c.f([]); var ns = c.i(42), alias = ns; {reads} }}"#)
        };
        let reads = "consume(alias['default']);".repeat(8);
        assert!(optimized(&factory(&reads), true));
        assert!(!optimized(&factory(&reads), false));
        assert!(!optimized(&factory(&format!("eval('x'); {reads}")), true));
        assert!(!optimized(
            &factory(&format!("function nested(alias) {{ {reads} }}")),
            true
        ));
        for usage in [
            "consume(ns[key]);",
            "consume(ns['a']);",
            "consume(other['default']);",
        ] {
            assert!(!optimized(&factory(&usage.repeat(8)), true), "{usage}");
        }
        assert!(!optimized(&factory("consume(alias['default']);"), true));
    }
}
