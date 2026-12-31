use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use turbo_tasks_backend::{db_invalidation::invalidation_reasons, StartupCacheState};
use turbo_tasks_hash::hash_xxh3_hash64;

pub(crate) const WASM_CACHE_MAGIC: &[u8; 16] = b"UTOO_WASM_CACHE2";
pub(crate) const WASM_CACHE_FORMAT_VERSION: u32 = 2;
pub(crate) const WASM_CACHE_HEADER_LEN: usize = 16 + 4 + 8 + 8 + 8 + 8;

/// Default safety ceiling on uncompressed snapshot size before allocating decode buffers or exporting.
pub(crate) const DEFAULT_PERSISTENT_CACHE_MAX_RAW_BYTES: usize = 128 * 1024 * 1024;
/// Default safety ceiling on compressed cache blob size before reading or writing OPFS.
pub(crate) const DEFAULT_PERSISTENT_CACHE_MAX_COMPRESSED_BYTES: usize = 64 * 1024 * 1024;
/// Hard ceiling on uncompressed snapshot size to keep wasm32 linear memory and workers safe.
/// Paired with zero-copy snapshot export and 4 MiB chunked LZ4, this keeps peak extra memory bounded.
pub(crate) const HARD_MAX_PERSISTENT_CACHE_RAW_BYTES: usize = 384 * 1024 * 1024;
/// Hard ceiling on compressed cache blob size to keep OPFS reads/writes and workers safe.
pub(crate) const HARD_MAX_PERSISTENT_CACHE_COMPRESSED_BYTES: usize = 192 * 1024 * 1024;
/// Uncompressed chunk size used for streaming LZ4 block compression/decompression.
pub(crate) const WASM_CACHE_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// Minimum allowed byte limit so a valid header plus at least one payload byte can be checked.
pub(crate) const MIN_PERSISTENT_CACHE_BYTES: usize = WASM_CACHE_HEADER_LEN + 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PersistentCacheLimits {
    pub(crate) max_raw_bytes: usize,
    pub(crate) max_compressed_bytes: usize,
}

impl Default for PersistentCacheLimits {
    fn default() -> Self {
        Self {
            max_raw_bytes: DEFAULT_PERSISTENT_CACHE_MAX_RAW_BYTES,
            max_compressed_bytes: DEFAULT_PERSISTENT_CACHE_MAX_COMPRESSED_BYTES,
        }
    }
}

fn resolve_limit(name: &str, value: Option<f64>, default: usize, hard_max: usize) -> usize {
    let Some(raw) = value else {
        return default;
    };
    if !raw.is_finite() || raw <= 0.0 {
        tracing::warn!(
            "[persistent-cache] invalid {name} ({raw}); falling back to default ({default} bytes)"
        );
        return default;
    }
    let truncated = raw.floor();
    if truncated > hard_max as f64 {
        tracing::warn!(
            "[persistent-cache] {name} ({raw}) exceeds hard ceiling ({hard_max} bytes); clamping"
        );
        return hard_max;
    }
    let parsed = truncated as usize;
    if parsed < MIN_PERSISTENT_CACHE_BYTES {
        tracing::warn!(
            "[persistent-cache] {name} ({parsed}) is below minimum \
             ({MIN_PERSISTENT_CACHE_BYTES} bytes); clamping"
        );
        return MIN_PERSISTENT_CACHE_BYTES;
    }
    parsed
}

impl PersistentCacheLimits {
    pub(crate) fn resolve(max_raw_bytes: Option<f64>, max_compressed_bytes: Option<f64>) -> Self {
        Self {
            max_raw_bytes: resolve_limit(
                "persistentCacheMaxRawBytes",
                max_raw_bytes,
                DEFAULT_PERSISTENT_CACHE_MAX_RAW_BYTES,
                HARD_MAX_PERSISTENT_CACHE_RAW_BYTES,
            ),
            max_compressed_bytes: resolve_limit(
                "persistentCacheMaxCompressedBytes",
                max_compressed_bytes,
                DEFAULT_PERSISTENT_CACHE_MAX_COMPRESSED_BYTES,
                HARD_MAX_PERSISTENT_CACHE_COMPRESSED_BYTES,
            ),
        }
    }
}

const SLOT_A_FILENAME: &str = "slot-a.bin";
const SLOT_B_FILENAME: &str = "slot-b.bin";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CacheSlot {
    A,
    B,
}

impl CacheSlot {
    pub(crate) fn other(self) -> Self {
        match self {
            CacheSlot::A => CacheSlot::B,
            CacheSlot::B => CacheSlot::A,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            CacheSlot::A => "a",
            CacheSlot::B => "b",
        }
    }

    pub(crate) fn filename(self) -> &'static str {
        match self {
            CacheSlot::A => SLOT_A_FILENAME,
            CacheSlot::B => SLOT_B_FILENAME,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DecodedCacheBlob {
    pub(crate) generation: u64,
    pub(crate) checksum: u64,
    pub(crate) raw: Vec<u8>,
}

fn short_sha(sha: &str) -> &str {
    if sha.len() > 12 {
        &sha[..12]
    } else {
        sha
    }
}

pub(crate) fn is_dirty_or_unknown_build() -> bool {
    let is_ci = option_env!("CI").is_some_and(|value| !value.is_empty());
    let main_sha = env!("VERGEN_GIT_SHA");
    let sub_sha = env!("UTOO_NEXTJS_GIT_SHA");
    let main_dirty = !is_ci && env!("VERGEN_GIT_DIRTY") == "true";
    let sub_dirty = !is_ci && env!("UTOO_NEXTJS_GIT_DIRTY") == "true";
    main_dirty || sub_dirty || main_sha == "unknown" || sub_sha == "unknown"
}

pub(crate) fn current_cache_version() -> String {
    let pkg_version = env!("CARGO_PKG_VERSION");
    let main_sha = short_sha(env!("VERGEN_GIT_SHA"));
    let sub_sha = short_sha(env!("UTOO_NEXTJS_GIT_SHA"));
    let is_ci = option_env!("CI").is_some_and(|value| !value.is_empty());
    let is_dirty =
        !is_ci && (env!("VERGEN_GIT_DIRTY") == "true" || env!("UTOO_NEXTJS_GIT_DIRTY") == "true");
    let raw = if is_dirty {
        format!("{pkg_version}-{main_sha}-{sub_sha}-dirty")
    } else {
        format!("{pkg_version}-{main_sha}-{sub_sha}")
    };
    sanitize_version_segment(&raw)
}

pub(crate) fn sanitize_version_segment(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches(['.', '-']);
    if trimmed.is_empty() {
        "unknown".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn current_fingerprint(cache_version: &str) -> u64 {
    let stamp = if is_dirty_or_unknown_build() {
        env!("UTOO_WASM_BUILD_STAMP")
    } else {
        "release"
    };
    let material = format!(
        "v{}:{}:{}:{}:{}",
        WASM_CACHE_FORMAT_VERSION,
        cache_version,
        env!("VERGEN_GIT_SHA"),
        env!("UTOO_NEXTJS_GIT_SHA"),
        stamp,
    );
    hash_xxh3_hash64(material.as_bytes())
}

#[derive(Debug)]
pub(crate) enum CacheEncodeError {
    RawLimitExceeded {
        raw_bytes: usize,
        limit_bytes: usize,
    },
    CompressedLimitExceeded {
        raw_bytes: usize,
        compressed_bytes: usize,
        limit_bytes: usize,
    },
    Other(anyhow::Error),
}

impl std::fmt::Display for CacheEncodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RawLimitExceeded {
                raw_bytes,
                limit_bytes,
            } => write!(
                f,
                "snapshot raw size ({raw_bytes} bytes) exceeds limit ({limit_bytes} bytes)"
            ),
            Self::CompressedLimitExceeded {
                compressed_bytes,
                limit_bytes,
                ..
            } => write!(
                f,
                "compressed cache blob ({compressed_bytes} bytes) exceeds limit ({limit_bytes} bytes)"
            ),
            Self::Other(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for CacheEncodeError {}

pub(crate) fn encode_wasm_cache_blob(
    raw: &[u8],
    fingerprint: u64,
    generation: u64,
    limits: PersistentCacheLimits,
) -> std::result::Result<(Vec<u8>, u64), CacheEncodeError> {
    if raw.len() > limits.max_raw_bytes {
        return Err(CacheEncodeError::RawLimitExceeded {
            raw_bytes: raw.len(),
            limit_bytes: limits.max_raw_bytes,
        });
    }

    let mut out = vec![0u8; WASM_CACHE_HEADER_LEN];
    let first_chunk_len = raw.len().min(WASM_CACHE_CHUNK_BYTES);
    let mut scratch = if first_chunk_len > 0 {
        vec![0u8; lz4_flex::block::get_maximum_output_size(first_chunk_len)]
    } else {
        Vec::new()
    };

    for chunk in raw.chunks(WASM_CACHE_CHUNK_BYTES) {
        let written = lz4_flex::block::compress_into(chunk, &mut scratch)
            .map_err(|err| CacheEncodeError::Other(err.into()))?;
        let chunk_len_u32 =
            u32::try_from(written).map_err(|err| CacheEncodeError::Other(err.into()))?;
        let next_total = out
            .len()
            .checked_add(4)
            .and_then(|n| n.checked_add(written))
            .ok_or_else(|| {
                CacheEncodeError::Other(anyhow::anyhow!("compressed cache blob size overflow"))
            })?;
        if next_total > limits.max_compressed_bytes {
            return Err(CacheEncodeError::CompressedLimitExceeded {
                raw_bytes: raw.len(),
                compressed_bytes: next_total,
                limit_bytes: limits.max_compressed_bytes,
            });
        }
        out.extend_from_slice(&chunk_len_u32.to_le_bytes());
        out.extend_from_slice(&scratch[..written]);
    }

    let checksum = hash_xxh3_hash64(&out[WASM_CACHE_HEADER_LEN..]);
    out[0..16].copy_from_slice(WASM_CACHE_MAGIC);
    out[16..20].copy_from_slice(&WASM_CACHE_FORMAT_VERSION.to_le_bytes());
    out[20..28].copy_from_slice(&fingerprint.to_le_bytes());
    out[28..36].copy_from_slice(&generation.to_le_bytes());
    out[36..44].copy_from_slice(&(raw.len() as u64).to_le_bytes());
    out[44..52].copy_from_slice(&checksum.to_le_bytes());
    Ok((out, checksum))
}

pub(crate) fn decode_wasm_cache_blob(
    blob: &[u8],
    expected_fingerprint: u64,
    limits: PersistentCacheLimits,
) -> Result<DecodedCacheBlob> {
    if blob.len() < WASM_CACHE_HEADER_LEN {
        bail!("cache blob too short ({} bytes)", blob.len());
    }
    if blob.len() > limits.max_compressed_bytes {
        bail!(
            "compressed cache blob ({} bytes) exceeds limit ({} bytes)",
            blob.len(),
            limits.max_compressed_bytes
        );
    }
    if &blob[0..16] != WASM_CACHE_MAGIC {
        bail!("cache magic mismatch");
    }
    let version = u32::from_le_bytes(blob[16..20].try_into()?);
    if version != WASM_CACHE_FORMAT_VERSION {
        bail!("cache format version mismatch: expected {WASM_CACHE_FORMAT_VERSION}, got {version}");
    }
    let fingerprint = u64::from_le_bytes(blob[20..28].try_into()?);
    if fingerprint != expected_fingerprint {
        bail!(
            "cache fingerprint mismatch: expected {expected_fingerprint:#x}, got {fingerprint:#x}"
        );
    }
    let generation = u64::from_le_bytes(blob[28..36].try_into()?);
    let raw_len_u64 = u64::from_le_bytes(blob[36..44].try_into()?);
    if raw_len_u64 > limits.max_raw_bytes as u64 {
        bail!(
            "declared raw snapshot size ({raw_len_u64} bytes) exceeds limit ({} bytes)",
            limits.max_raw_bytes
        );
    }
    let expected_checksum = u64::from_le_bytes(blob[44..52].try_into()?);
    let payload = &blob[WASM_CACHE_HEADER_LEN..];
    let actual_checksum = hash_xxh3_hash64(payload);
    if actual_checksum != expected_checksum {
        bail!("cache checksum mismatch: expected {expected_checksum:#x}, got {actual_checksum:#x}");
    }

    let raw_len = usize::try_from(raw_len_u64)?;
    let mut raw = vec![0u8; raw_len];
    let mut cursor = 0usize;
    let mut out_offset = 0usize;

    while out_offset < raw_len {
        let end_len = cursor
            .checked_add(4)
            .ok_or_else(|| anyhow::anyhow!("cache chunk header offset overflow"))?;
        if end_len > payload.len() {
            bail!(
                "truncated cache chunk length at offset {cursor} (payload len {})",
                payload.len()
            );
        }
        let chunk_compressed_len =
            u32::from_le_bytes(payload[cursor..end_len].try_into()?) as usize;
        cursor = end_len;
        let end_chunk = cursor
            .checked_add(chunk_compressed_len)
            .ok_or_else(|| anyhow::anyhow!("cache chunk payload offset overflow"))?;
        if end_chunk > payload.len() {
            bail!(
                "truncated cache chunk payload: need {chunk_compressed_len} bytes at offset \
                 {cursor} (payload len {})",
                payload.len()
            );
        }
        let expected_chunk_raw = (raw_len - out_offset).min(WASM_CACHE_CHUNK_BYTES);
        let decoded_len = lz4_flex::block::decompress_into(
            &payload[cursor..end_chunk],
            &mut raw[out_offset..out_offset + expected_chunk_raw],
        )?;
        if decoded_len != expected_chunk_raw {
            bail!(
                "decompressed chunk length mismatch at offset {out_offset}: expected \
                 {expected_chunk_raw}, got {decoded_len}"
            );
        }
        cursor = end_chunk;
        out_offset += decoded_len;
    }

    if cursor != payload.len() {
        bail!(
            "unexpected trailing bytes in cache payload: consumed {cursor} of {} bytes",
            payload.len()
        );
    }

    Ok(DecodedCacheBlob {
        generation,
        checksum: actual_checksum,
        raw,
    })
}

pub(crate) fn format_invalidation_warning(reason_code: Option<&str>) -> String {
    let reason_msg = match reason_code {
        Some(invalidation_reasons::PANIC) => {
            " because we previously detected an internal error in Turbopack"
        }
        Some(invalidation_reasons::USER_REQUEST) => " as the result of a user request",
        Some(invalidation_reasons::UNREADABLE) => {
            " because it could not be read. Its files may have been modified or deleted by \
             another process"
        }
        _ => "",
    };
    format!(
        "Turbopack's persistent cache has been deleted{reason_msg}. Builds or page loads may \
         be slower as a result."
    )
}

pub(crate) fn startup_state_label(state: &StartupCacheState) -> &'static str {
    match state {
        StartupCacheState::NoCache => "no_cache",
        StartupCacheState::Cached => "cached",
        StartupCacheState::Invalidated { .. } => "invalidated",
    }
}

pub(crate) fn resolve_open_cache_state(
    startup_state: &StartupCacheState,
    ignore_persistent_cache: bool,
    hydrate_failed: bool,
) -> (&'static str, Option<String>) {
    if hydrate_failed {
        return ("hydrate-failed", None);
    }
    if ignore_persistent_cache
        && matches!(
            startup_state,
            StartupCacheState::Invalidated {
                reason_code: Some(code),
            } if code == invalidation_reasons::USER_REQUEST
        )
    {
        return ("ignored", None);
    }
    match startup_state {
        StartupCacheState::NoCache => ("no-cache", None),
        StartupCacheState::Cached => ("cached", None),
        StartupCacheState::Invalidated { reason_code } => ("invalidated", reason_code.clone()),
    }
}

/// Serde adapter storing `u64` checksums as fixed-width 16-char lowercase hex strings so JS tools
/// never lose precision past `Number.MAX_SAFE_INTEGER`, while still accepting legacy JSON integers.
pub(crate) mod hex_u64 {
    use serde::{de, Deserializer, Serializer};

    pub(crate) fn serialize<S>(value: &u64, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&format!("{value:016x}"))
    }

    pub(crate) fn deserialize<'de, D>(deserializer: D) -> Result<u64, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct HexOrU64Visitor;

        impl<'de> de::Visitor<'de> for HexOrU64Visitor {
            type Value = u64;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a 16-char hex string or unsigned 64-bit integer")
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
                Ok(value)
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                let trimmed = value.strip_prefix("0x").unwrap_or(value);
                u64::from_str_radix(trimmed, 16)
                    .map_err(|_| E::custom(format!("invalid hex checksum: {value}")))
            }
        }

        deserializer.deserialize_any(HexOrU64Visitor)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_version_segment_cleans_unsafe_chars() {
        assert_eq!(sanitize_version_segment("1.2.3-abc/def"), "1.2.3-abc-def");
        assert_eq!(sanitize_version_segment("...///---"), "unknown");
        assert_eq!(sanitize_version_segment(".alpha_1-"), "alpha_1");
    }

    #[test]
    fn blob_roundtrip_and_header_validation() {
        let raw = b"hello persistent cache snapshot payload".repeat(32);
        let fp = 0x1234_5678_9abc_def0;
        let limits = PersistentCacheLimits::default();
        let (blob, checksum) = encode_wasm_cache_blob(&raw, fp, 7, limits).unwrap();
        assert!(blob.len() >= WASM_CACHE_HEADER_LEN);

        let decoded = decode_wasm_cache_blob(&blob, fp, limits).unwrap();
        assert_eq!(decoded.generation, 7);
        assert_eq!(decoded.checksum, checksum);
        assert_eq!(decoded.raw, raw);
    }

    #[test]
    fn decode_rejects_corrupt_magic_version_fingerprint_checksum_and_truncation() {
        let raw = b"sample snapshot data";
        let fp = 0xdead_beef;
        let limits = PersistentCacheLimits::default();
        let (blob, _) = encode_wasm_cache_blob(raw, fp, 1, limits).unwrap();

        assert!(decode_wasm_cache_blob(&blob[..10], fp, limits).is_err());

        let mut bad_magic = blob.clone();
        bad_magic[0] ^= 0xff;
        assert!(decode_wasm_cache_blob(&bad_magic, fp, limits).is_err());

        let mut bad_version = blob.clone();
        bad_version[16..20].copy_from_slice(&99u32.to_le_bytes());
        assert!(decode_wasm_cache_blob(&bad_version, fp, limits).is_err());

        assert!(decode_wasm_cache_blob(&blob, fp ^ 1, limits).is_err());

        let mut bad_checksum = blob.clone();
        let last = bad_checksum.len() - 1;
        bad_checksum[last] ^= 0x01;
        assert!(decode_wasm_cache_blob(&bad_checksum, fp, limits).is_err());
    }

    #[test]
    fn decode_rejects_excessive_declared_raw_len() {
        let raw = b"small payload";
        let fp = 42;
        let limits = PersistentCacheLimits::default();
        let (mut blob, _) = encode_wasm_cache_blob(raw, fp, 1, limits).unwrap();
        let oversized = (limits.max_raw_bytes as u64) + 1;
        blob[36..44].copy_from_slice(&oversized.to_le_bytes());
        assert!(decode_wasm_cache_blob(&blob, fp, limits).is_err());

        // Raising limits up to the hard ceiling allows a declared size above default.
        let raised = PersistentCacheLimits {
            max_raw_bytes: HARD_MAX_PERSISTENT_CACHE_RAW_BYTES,
            max_compressed_bytes: HARD_MAX_PERSISTENT_CACHE_COMPRESSED_BYTES,
        };
        let above_hard = (HARD_MAX_PERSISTENT_CACHE_RAW_BYTES as u64) + 1;
        blob[36..44].copy_from_slice(&above_hard.to_le_bytes());
        assert!(decode_wasm_cache_blob(&blob, fp, raised).is_err());
    }

    #[test]
    fn limits_resolve_defaults_clamping_and_invalid_values() {
        assert_eq!(
            PersistentCacheLimits::resolve(None, None),
            PersistentCacheLimits {
                max_raw_bytes: DEFAULT_PERSISTENT_CACHE_MAX_RAW_BYTES,
                max_compressed_bytes: DEFAULT_PERSISTENT_CACHE_MAX_COMPRESSED_BYTES,
            }
        );
        assert_eq!(
            PersistentCacheLimits::resolve(Some(1024.9), Some(512.0)),
            PersistentCacheLimits {
                max_raw_bytes: 1024,
                max_compressed_bytes: 512,
            }
        );
        assert_eq!(
            PersistentCacheLimits::resolve(Some(1e12), Some(u64::MAX as f64)),
            PersistentCacheLimits {
                max_raw_bytes: HARD_MAX_PERSISTENT_CACHE_RAW_BYTES,
                max_compressed_bytes: HARD_MAX_PERSISTENT_CACHE_COMPRESSED_BYTES,
            }
        );
        for invalid in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(
                PersistentCacheLimits::resolve(Some(invalid), Some(invalid)),
                PersistentCacheLimits::default()
            );
        }
        assert_eq!(
            PersistentCacheLimits::resolve(Some(1.0), Some(10.0)),
            PersistentCacheLimits {
                max_raw_bytes: MIN_PERSISTENT_CACHE_BYTES,
                max_compressed_bytes: MIN_PERSISTENT_CACHE_BYTES,
            }
        );
    }

    #[test]
    fn encode_and_decode_respect_custom_limits() {
        let raw = b"0123456789abcdef".repeat(32); // 512 bytes
        let fp = 7;
        let generous = PersistentCacheLimits {
            max_raw_bytes: 1024,
            max_compressed_bytes: 1024,
        };
        let (blob, _) = encode_wasm_cache_blob(&raw, fp, 1, generous).unwrap();
        assert!(decode_wasm_cache_blob(&blob, fp, generous).is_ok());

        let tight_raw = PersistentCacheLimits {
            max_raw_bytes: 256,
            max_compressed_bytes: 1024,
        };
        assert!(encode_wasm_cache_blob(&raw, fp, 1, tight_raw).is_err());
        assert!(decode_wasm_cache_blob(&blob, fp, tight_raw).is_err());

        let tight_compressed = PersistentCacheLimits {
            max_raw_bytes: 1024,
            max_compressed_bytes: blob.len() - 1,
        };
        assert!(encode_wasm_cache_blob(&raw, fp, 1, tight_compressed).is_err());
        assert!(decode_wasm_cache_blob(&blob, fp, tight_compressed).is_err());
    }

    #[test]
    fn chunked_roundtrip_handles_empty_and_multi_chunk_payloads() {
        let fp = 0x0123_4567_89ab_cdef;
        let limits = PersistentCacheLimits::default();

        // Empty payload
        let (empty_blob, empty_checksum) = encode_wasm_cache_blob(&[], fp, 1, limits).unwrap();
        assert_eq!(empty_blob.len(), WASM_CACHE_HEADER_LEN);
        let empty_decoded = decode_wasm_cache_blob(&empty_blob, fp, limits).unwrap();
        assert!(empty_decoded.raw.is_empty());
        assert_eq!(empty_decoded.checksum, empty_checksum);

        // Multi-chunk payloads crossing 4 MiB boundaries
        for len in [
            WASM_CACHE_CHUNK_BYTES + 12_345,
            2 * WASM_CACHE_CHUNK_BYTES + 7,
        ] {
            let raw: Vec<u8> = (0..len).map(|i| ((i * 31 + 17) & 0xff) as u8).collect();
            let (blob, checksum) = encode_wasm_cache_blob(&raw, fp, 9, limits).unwrap();
            let decoded = decode_wasm_cache_blob(&blob, fp, limits).unwrap();
            assert_eq!(decoded.generation, 9);
            assert_eq!(decoded.checksum, checksum);
            assert_eq!(decoded.raw, raw);
        }
    }

    #[test]
    fn decode_rejects_truncated_chunk_and_trailing_bytes() {
        let fp = 0xaaaa_bbbb;
        let limits = PersistentCacheLimits::default();
        let raw = b"chunked validation payload".repeat(16);
        let (blob, _) = encode_wasm_cache_blob(&raw, fp, 1, limits).unwrap();

        // Truncated chunk with recomputed checksum
        let mut truncated = blob[..blob.len() - 3].to_vec();
        let trunc_cs = hash_xxh3_hash64(&truncated[WASM_CACHE_HEADER_LEN..]);
        truncated[44..52].copy_from_slice(&trunc_cs.to_le_bytes());
        assert!(decode_wasm_cache_blob(&truncated, fp, limits).is_err());

        // Trailing garbage byte with recomputed checksum
        let mut trailing = blob.clone();
        trailing.push(0x42);
        let trail_cs = hash_xxh3_hash64(&trailing[WASM_CACHE_HEADER_LEN..]);
        trailing[44..52].copy_from_slice(&trail_cs.to_le_bytes());
        assert!(decode_wasm_cache_blob(&trailing, fp, limits).is_err());
    }

    #[test]
    fn hex_u64_roundtrip_and_legacy_int() {
        #[derive(Serialize, Deserialize)]
        struct Wrapper {
            #[serde(with = "hex_u64")]
            checksum: u64,
        }

        let value = 0xfedcba9876543210u64;
        let encoded = serde_json::to_string(&Wrapper { checksum: value }).unwrap();
        assert_eq!(encoded, r#"{"checksum":"fedcba9876543210"}"#);
        let decoded: Wrapper = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.checksum, value);

        let legacy: Wrapper = serde_json::from_str(r#"{"checksum":123456}"#).unwrap();
        assert_eq!(legacy.checksum, 123456);
    }

    #[test]
    fn resolve_open_cache_state_covers_all_five_states() {
        assert_eq!(
            resolve_open_cache_state(&StartupCacheState::Cached, false, false),
            ("cached", None)
        );
        assert_eq!(
            resolve_open_cache_state(&StartupCacheState::NoCache, false, false),
            ("no-cache", None)
        );
        assert_eq!(
            resolve_open_cache_state(
                &StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::USER_REQUEST.to_string()),
                },
                true,
                false,
            ),
            ("ignored", None)
        );
        assert_eq!(
            resolve_open_cache_state(
                &StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::USER_REQUEST.to_string()),
                },
                false,
                false,
            ),
            (
                "invalidated",
                Some(invalidation_reasons::USER_REQUEST.to_string()),
            )
        );
        assert_eq!(
            resolve_open_cache_state(
                &StartupCacheState::Invalidated {
                    reason_code: Some(invalidation_reasons::PANIC.to_string()),
                },
                true,
                false,
            ),
            ("invalidated", Some(invalidation_reasons::PANIC.to_string()))
        );
        assert_eq!(
            resolve_open_cache_state(&StartupCacheState::Cached, false, true),
            ("hydrate-failed", None)
        );
        assert_eq!(startup_state_label(&StartupCacheState::NoCache), "no_cache");
    }
}
