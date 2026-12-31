import type {
  BuildCallOptions,
  DevOptions,
  PersistentCacheSaveEvent,
} from "../types";

export interface ResolvedPersistentCacheOptions {
  enabled?: boolean;
  ignore?: boolean;
  maxRawBytes?: number;
  maxCompressedBytes?: number;
}

export interface ResolvedDevPersistentCacheOptions
  extends ResolvedPersistentCacheOptions {
  onSave?: (event: PersistentCacheSaveEvent) => void;
}

type CacheOptionSource = Pick<
  BuildCallOptions,
  | "cache"
  | "persistentCaching"
  | "ignorePersistentCache"
  | "persistentCacheMaxRawBytes"
  | "persistentCacheMaxCompressedBytes"
>;

/**
 * Resolves nested `options.cache.*` fields with precedence over the deprecated
 * top-level persistent cache flags.
 */
export function resolvePersistentCacheOptions(
  options?: CacheOptionSource,
): ResolvedPersistentCacheOptions {
  return {
    enabled: options?.cache?.enabled ?? options?.persistentCaching,
    ignore: options?.cache?.ignore ?? options?.ignorePersistentCache,
    maxRawBytes:
      options?.cache?.maxRawBytes ?? options?.persistentCacheMaxRawBytes,
    maxCompressedBytes:
      options?.cache?.maxCompressedBytes ??
      options?.persistentCacheMaxCompressedBytes,
  };
}

export function resolveDevPersistentCacheOptions(
  options?: Pick<
    DevOptions,
    | "cache"
    | "persistentCaching"
    | "ignorePersistentCache"
    | "persistentCacheMaxRawBytes"
    | "persistentCacheMaxCompressedBytes"
  >,
): ResolvedDevPersistentCacheOptions {
  return {
    ...resolvePersistentCacheOptions(options),
    onSave: options?.cache?.onSave,
  };
}

/**
 * Strips non-cloneable fields (such as `onSave` when a caller shares a
 * `DevPersistentCacheOptions` object with `build()`) before crossing Comlink.
 */
export function sanitizeBuildCallOptions(
  options?: BuildCallOptions,
): BuildCallOptions | undefined {
  if (!options || options.cache == null) {
    return options;
  }
  const { enabled, ignore, maxRawBytes, maxCompressedBytes } = options.cache;
  const sanitizedCache: NonNullable<BuildCallOptions["cache"]> = {};
  if (enabled !== undefined) {
    sanitizedCache.enabled = enabled;
  }
  if (ignore !== undefined) {
    sanitizedCache.ignore = ignore;
  }
  if (maxRawBytes !== undefined) {
    sanitizedCache.maxRawBytes = maxRawBytes;
  }
  if (maxCompressedBytes !== undefined) {
    sanitizedCache.maxCompressedBytes = maxCompressedBytes;
  }
  return {
    ...options,
    cache: sanitizedCache,
  };
}
