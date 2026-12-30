import type {
  TurbopackLoaderBuiltinCondition,
  TurbopackLoaderItem,
  TurbopackRuleCondition,
  TurbopackRuleConfigCollection,
  TurbopackRuleConfigItem,
} from "./config";

export type SerializedRegexComponents = {
  source: string;
  flags: string;
};

export type SerializedRuleCondition =
  | { all: SerializedRuleCondition[] }
  | { any: SerializedRuleCondition[] }
  | { not: SerializedRuleCondition }
  | TurbopackLoaderBuiltinCondition
  | {
      path?:
        | { type: "regex"; value: SerializedRegexComponents }
        | { type: "glob"; value: string };
      content?: SerializedRegexComponents;
      query?:
        | { type: "regex"; value: SerializedRegexComponents }
        | { type: "constant"; value: string };
      contentType?:
        | { type: "regex"; value: SerializedRegexComponents }
        | { type: "glob"; value: string };
    };

export interface SerializeModuleRulesOptions {
  /** Optional validation hook invoked for each loader entry before serialization. */
  checkLoaderItem?: (loaderItem: TurbopackLoaderItem, glob: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRegexComponents(value: unknown): value is SerializedRegexComponents {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    typeof value.source === "string" &&
    typeof value.flags === "string"
  );
}

function toRegexComponents(regex: RegExp): SerializedRegexComponents {
  return {
    source: regex.source,
    flags: regex.flags,
  };
}

function isSerializedTaggedString(
  value: unknown,
  tag: "glob" | "constant",
): value is { type: "glob" | "constant"; value: string } {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 && value.type === tag && typeof value.value === "string"
  );
}

function isSerializedTaggedRegex(
  value: unknown,
): value is { type: "regex"; value: SerializedRegexComponents } {
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    value.type === "regex" &&
    isRegexComponents(value.value)
  );
}

function serializePathLike(
  value: unknown,
  stringTag: "glob" | "constant",
):
  | { type: "regex"; value: SerializedRegexComponents }
  | { type: "glob" | "constant"; value: string }
  | undefined {
  if (value == null) {
    return undefined;
  }
  if (value instanceof RegExp) {
    return {
      type: "regex",
      value: toRegexComponents(value),
    };
  }
  if (isSerializedTaggedRegex(value)) {
    return {
      type: "regex",
      value: { source: value.value.source, flags: value.value.flags },
    };
  }
  if (isSerializedTaggedString(value, stringTag)) {
    return {
      type: stringTag,
      value: value.value,
    };
  }
  return {
    type: stringTag,
    value: value as string,
  };
}

function serializeContent(
  value: unknown,
): SerializedRegexComponents | undefined {
  if (value == null) {
    return undefined;
  }
  if (value instanceof RegExp) {
    return toRegexComponents(value);
  }
  if (isRegexComponents(value)) {
    return { source: value.source, flags: value.flags };
  }
  return value as SerializedRegexComponents;
}

/**
 * Converts a `TurbopackRuleCondition` into the JSON-serializable wire format expected by
 * Rust `pack_core::config::ConfigConditionItem`.
 *
 * This function is idempotent: pre-serialized `{ type, value }` and `{ source, flags }`
 * objects are preserved without double-wrapping.
 */
export function serializeRuleCondition(
  cond: TurbopackRuleCondition | SerializedRuleCondition,
): SerializedRuleCondition {
  if (typeof cond === "string") {
    return cond;
  }
  if ("all" in cond) {
    return { ...cond, all: cond.all.map(serializeRuleCondition) };
  }
  if ("any" in cond) {
    return { ...cond, any: cond.any.map(serializeRuleCondition) };
  }
  if ("not" in cond) {
    return { ...cond, not: serializeRuleCondition(cond.not) };
  }

  return {
    ...cond,
    path: serializePathLike(cond.path, "glob") as
      | { type: "regex"; value: SerializedRegexComponents }
      | { type: "glob"; value: string }
      | undefined,
    content: serializeContent(cond.content),
    query: serializePathLike(cond.query, "constant") as
      | { type: "regex"; value: SerializedRegexComponents }
      | { type: "constant"; value: string }
      | undefined,
    contentType: serializePathLike(cond.contentType, "glob") as
      | { type: "regex"; value: SerializedRegexComponents }
      | { type: "glob"; value: string }
      | undefined,
  };
}

/**
 * Returns a shallow-copied `rules` record with serialized `condition` fields.
 * Does not mutate the input object in-place.
 */
export function serializeModuleRules(
  turbopackRules: Record<string, TurbopackRuleConfigCollection>,
  options?: SerializeModuleRulesOptions,
): Record<string, any> {
  const checkLoaderItem = options?.checkLoaderItem;
  // A glob such as "__proto__" must be stored as an ordinary rule key.
  const serializedRules: Record<string, any> = Object.create(null);

  for (const [glob, rule] of Object.entries(turbopackRules)) {
    if (Array.isArray(rule)) {
      serializedRules[glob] = rule.map((item) => {
        if (
          typeof item !== "string" &&
          ("loaders" in item || "type" in item || "condition" in item)
        ) {
          return serializeConfigItem(item as TurbopackRuleConfigItem, glob);
        }
        checkLoaderItem?.(item as TurbopackLoaderItem, glob);
        return item;
      });
    } else {
      serializedRules[glob] = serializeConfigItem(rule, glob);
    }
  }

  return serializedRules;

  function serializeConfigItem(
    rule: TurbopackRuleConfigItem,
    glob: string,
  ): any {
    if (!rule) return rule;
    if (checkLoaderItem && rule.loaders) {
      for (const item of rule.loaders) {
        checkLoaderItem(item, glob);
      }
    }
    if (rule.condition != null) {
      return {
        ...rule,
        condition: serializeRuleCondition(rule.condition),
      };
    }
    return rule;
  }
}
