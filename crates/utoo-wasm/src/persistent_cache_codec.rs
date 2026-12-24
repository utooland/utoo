use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use turbo_tasks_backend::{db_invalidation::invalidation_reasons, StartupCacheState};
use turbo_tasks_hash::hash_xxh3_hash64;

pub(crate) const WASM_CACHE_MAGIC: &[u8; 16] = b"UTOO_WASM_CACHE2";
pub(crate) const WASM_CACHE_FORMAT_VERSION: u32 = 2;
pub(crate) const WASM_CACHE_HEADER_LEN: usize = 16 + 4 + 8 + 8 + 8 + 8;

/// Safety ceiling on uncompressed snapshot size before allocating decode buffers or exporting.
pub(crate) const MAX_PERSISTENT_CACHE_RAW_BYTES: usize = 128 * 1024 * 1024;
/// Safety ceiling on compressed cache blob size before reading or writing OPFS.
pub(crate) const MAX_PERSISTENT_CACHE_COMPRESSED_BYTES: usize = 64 * 1024 * 1024;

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

pub(crate) fn encode_wasm_cache_blob(
    raw: &[u8],
    fingerprint: u64,
    generation: u64,
) -> Result<(Vec<u8>, u64)> {
    if raw.len() > MAX_PERSISTENT_CACHE_RAW_BYTES {
        bail!(
            "snapshot raw size ({} bytes) exceeds limit ({MAX_PERSISTENT_CACHE_RAW_BYTES} bytes)",
            raw.len(),
        );
    }
    let compressed = lz4_flex::block::compress(raw);
    let checksum = hash_xxh3_hash64(&compressed);
    let total_len = WASM_CACHE_HEADER_LEN + compressed.len();
    if total_len > MAX_PERSISTENT_CACHE_COMPRESSED_BYTES {
        bail!(
            "compressed cache blob ({total_len} bytes) exceeds limit \
             ({MAX_PERSISTENT_CACHE_COMPRESSED_BYTES} bytes)"
        );
    }
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(WASM_CACHE_MAGIC);
    out.extend_from_slice(&WASM_CACHE_FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&fingerprint.to_le_bytes());
    out.extend_from_slice(&generation.to_le_bytes());
    out.extend_from_slice(&(raw.len() as u64).to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&compressed);
    Ok((out, checksum))
}

pub(crate) fn decode_wasm_cache_blob(
    blob: &[u8],
    expected_fingerprint: u64,
) -> Result<DecodedCacheBlob> {
    if blob.len() < WASM_CACHE_HEADER_LEN {
        bail!("cache blob too short ({} bytes)", blob.len());
    }
    if blob.len() > MAX_PERSISTENT_CACHE_COMPRESSED_BYTES {
        bail!(
            "compressed cache blob ({} bytes) exceeds limit \
             ({MAX_PERSISTENT_CACHE_COMPRESSED_BYTES} bytes)",
            blob.len()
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
    if raw_len_u64 > MAX_PERSISTENT_CACHE_RAW_BYTES as u64 {
        bail!(
            "declared raw snapshot size ({raw_len_u64} bytes) exceeds limit \
             ({MAX_PERSISTENT_CACHE_RAW_BYTES} bytes)"
        );
    }
    let expected_checksum = u64::from_le_bytes(blob[44..52].try_into()?);
    let payload = &blob[WASM_CACHE_HEADER_LEN..];
    let actual_checksum = hash_xxh3_hash64(payload);
    if actual_checksum != expected_checksum {
        bail!("cache checksum mismatch: expected {expected_checksum:#x}, got {actual_checksum:#x}");
    }
    let raw_len = usize::try_from(raw_len_u64)?;
    let raw = lz4_flex::block::decompress(payload, raw_len)?;
    if raw.len() != raw_len {
        bail!(
            "decompressed snapshot length mismatch: expected {raw_len}, got {}",
            raw.len()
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
        let (blob, checksum) = encode_wasm_cache_blob(&raw, fp, 7).unwrap();
        assert!(blob.len() >= WASM_CACHE_HEADER_LEN);

        let decoded = decode_wasm_cache_blob(&blob, fp).unwrap();
        assert_eq!(decoded.generation, 7);
        assert_eq!(decoded.checksum, checksum);
        assert_eq!(decoded.raw, raw);
    }

    #[test]
    fn decode_rejects_corrupt_magic_version_fingerprint_checksum_and_truncation() {
        let raw = b"sample snapshot data";
        let fp = 0xdead_beef;
        let (blob, _) = encode_wasm_cache_blob(raw, fp, 1).unwrap();

        assert!(decode_wasm_cache_blob(&blob[..10], fp).is_err());

        let mut bad_magic = blob.clone();
        bad_magic[0] ^= 0xff;
        assert!(decode_wasm_cache_blob(&bad_magic, fp).is_err());

        let mut bad_version = blob.clone();
        bad_version[16..20].copy_from_slice(&99u32.to_le_bytes());
        assert!(decode_wasm_cache_blob(&bad_version, fp).is_err());

        assert!(decode_wasm_cache_blob(&blob, fp ^ 1).is_err());

        let mut bad_checksum = blob.clone();
        let last = bad_checksum.len() - 1;
        bad_checksum[last] ^= 0x01;
        assert!(decode_wasm_cache_blob(&bad_checksum, fp).is_err());
    }

    #[test]
    fn decode_rejects_excessive_declared_raw_len() {
        let raw = b"small payload";
        let fp = 42;
        let (mut blob, _) = encode_wasm_cache_blob(raw, fp, 1).unwrap();
        let oversized = (MAX_PERSISTENT_CACHE_RAW_BYTES as u64) + 1;
        blob[36..44].copy_from_slice(&oversized.to_le_bytes());
        assert!(decode_wasm_cache_blob(&blob, fp).is_err());
    }

    #[test]
    fn hex_u64_roundtrip_and_legacy_int() {
        #[derive(Serialize, Deserialize)]
        struct Wrapper {
            #[serde(with = "hex_u64")]
            checksum: u64,
        }

        let value = 0xfedc_ba98_7654_3210u64;
        let encoded = serde_json::to_string(&Wrapper { checksum: value }).unwrap();
        assert_eq!(encoded, r#"{"checksum":"fedcba9876543210"}"#);
        let decoded: Wrapper = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.checksum, value);

        let legacy: Wrapper = serde_json::from_str(r#"{"checksum":123456}"#).unwrap();
        assert_eq!(legacy.checksum, 123456);
    }
}
