import { type ConfigComplete, serializeModuleRules } from "@utoo/pack-shared";

/**
 * Returns a shallow-copied config with serialized `module.rules[].condition`
 * fields suitable for `utoo-wasm` JSON deserialization.
 * Does not mutate the caller's config object in-place.
 */
export function serializeConfigForWasm(
  config?: ConfigComplete,
): ConfigComplete | undefined {
  if (!config?.module?.rules) {
    return config;
  }
  return {
    ...config,
    module: {
      ...config.module,
      rules: serializeModuleRules(config.module.rules),
    },
  };
}
