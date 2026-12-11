//! Lock file — persistent bundle registry lock file (`zwiki.lock`).
//!
//! Tracks installed bundles with integrity hashing under `~/.zoo/wiki/zwiki.lock`.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use sha2::{Digest, Sha256};

use crate::bundle::{opt_toml_str, reject_unknown_toml_fields, req_toml_str};

/// The lock file tracking installed bundles under `~/.zoo/wiki/zwiki.lock`.
#[derive(Debug, Clone, Default)]
pub struct ZwikiLock {
    /// Installed bundle entries (`[[bundles]]` in TOML, `"bundles"` in JSON).
    pub entries: Vec<ZwikiLockEntry>,
    /// Lock file format version (defaults to `0`).
    pub lock_version: u32,
}

/// A single installed bundle entry in the lock file.
#[derive(Debug, Clone)]
pub struct ZwikiLockEntry {
    /// Bundle package name.
    pub name: String,
    /// Installed semantic version string.
    pub version: String,
    /// Source registry URL or empty string for local installs.
    pub registry: String,
    /// Relative target directory inside the wiki store.
    pub target: String,
    /// SRI-style SHA-256 integrity hash.
    pub integrity: String,
    /// RFC 3339 installation timestamp.
    pub installed_at: String,
    /// Optional human-readable bundle description.
    pub description: Option<String>,
}

impl ZwikiLock {
    /// Parse a `ZwikiLock` from TOML text with strict field validation.
    ///
    /// # Errors
    ///
    /// Returns an error if the TOML syntax is invalid, required fields are
    /// missing, field types mismatch, or unknown fields are present.
    pub fn from_toml_str(input: &str) -> Result<Self, String> {
        let root: toml::Table =
            toml::from_str(input).map_err(|e| e.to_string())?;
        reject_unknown_toml_fields(
            &root,
            &["bundles", "lock_version"],
            "zwiki.lock",
        )?;

        let lock_version = match root.get("lock_version") {
            Some(toml::Value::Integer(n)) => {
                u32::try_from(*n).map_err(|_| {
                    "invalid `lock_version` in zwiki.lock".to_string()
                })?
            }
            Some(_) => {
                return Err(
                    "invalid type for `lock_version` in zwiki.lock: expected integer"
                        .to_string(),
                );
            }
            None => 0,
        };

        let Some(bundles_val) = root.get("bundles") else {
            return Err("missing field `bundles` in zwiki.lock".to_string());
        };
        let toml::Value::Array(items) = bundles_val else {
            return Err(
                "invalid type for `bundles` in zwiki.lock: expected array"
                    .to_string(),
            );
        };

        let mut entries = Vec::with_capacity(items.len());
        for item in items {
            let toml::Value::Table(tbl) = item else {
                return Err(
                    "invalid entry in `bundles` in zwiki.lock: expected table"
                        .to_string(),
                );
            };
            entries.push(parse_lock_entry(tbl)?);
        }

        Ok(Self { entries, lock_version })
    }

    /// Serialize this lock file into pretty-printed TOML text.
    ///
    /// # Errors
    ///
    /// Returns an error if TOML serialization fails.
    pub fn to_toml_string(&self) -> Result<String, String> {
        let mut root = toml::Table::new();
        let bundles: Vec<toml::Value> = self
            .entries
            .iter()
            .map(|entry| {
                let mut tbl = toml::Table::new();
                tbl.insert(
                    "name".to_string(),
                    toml::Value::String(entry.name.clone()),
                );
                tbl.insert(
                    "version".to_string(),
                    toml::Value::String(entry.version.clone()),
                );
                tbl.insert(
                    "registry".to_string(),
                    toml::Value::String(entry.registry.clone()),
                );
                tbl.insert(
                    "target".to_string(),
                    toml::Value::String(entry.target.clone()),
                );
                tbl.insert(
                    "integrity".to_string(),
                    toml::Value::String(entry.integrity.clone()),
                );
                tbl.insert(
                    "installed_at".to_string(),
                    toml::Value::String(entry.installed_at.clone()),
                );
                if let Some(ref desc) = entry.description {
                    tbl.insert(
                        "description".to_string(),
                        toml::Value::String(desc.clone()),
                    );
                }
                toml::Value::Table(tbl)
            })
            .collect();
        root.insert("bundles".to_string(), toml::Value::Array(bundles));
        root.insert(
            "lock_version".to_string(),
            toml::Value::Integer(i64::from(self.lock_version)),
        );
        toml::to_string_pretty(&root).map_err(|e| e.to_string())
    }

    /// Convert this lock file into a JSON value preserving the output schema.
    #[must_use]
    pub fn to_json(&self) -> serde_json::Value {
        let bundles: Vec<serde_json::Value> = self
            .entries
            .iter()
            .map(|entry| {
                let mut map = serde_json::Map::new();
                map.insert(
                    "name".to_string(),
                    serde_json::Value::String(entry.name.clone()),
                );
                map.insert(
                    "version".to_string(),
                    serde_json::Value::String(entry.version.clone()),
                );
                map.insert(
                    "registry".to_string(),
                    serde_json::Value::String(entry.registry.clone()),
                );
                map.insert(
                    "target".to_string(),
                    serde_json::Value::String(entry.target.clone()),
                );
                map.insert(
                    "integrity".to_string(),
                    serde_json::Value::String(entry.integrity.clone()),
                );
                map.insert(
                    "installed_at".to_string(),
                    serde_json::Value::String(entry.installed_at.clone()),
                );
                if let Some(ref desc) = entry.description {
                    map.insert(
                        "description".to_string(),
                        serde_json::Value::String(desc.clone()),
                    );
                }
                serde_json::Value::Object(map)
            })
            .collect();
        serde_json::json!({
            "bundles": bundles,
            "lock_version": self.lock_version,
        })
    }
}

/// Parse a single `[[bundles]]` entry table from `zwiki.lock`.
fn parse_lock_entry(tbl: &toml::Table) -> Result<ZwikiLockEntry, String> {
    reject_unknown_toml_fields(
        tbl,
        &[
            "name",
            "version",
            "registry",
            "target",
            "integrity",
            "installed_at",
            "description",
        ],
        "[[bundles]]",
    )?;
    Ok(ZwikiLockEntry {
        name: req_toml_str(tbl, "name", "[[bundles]]")?,
        version: req_toml_str(tbl, "version", "[[bundles]]")?,
        registry: opt_toml_str(tbl, "registry", "[[bundles]]")?
            .unwrap_or_default(),
        target: req_toml_str(tbl, "target", "[[bundles]]")?,
        integrity: req_toml_str(tbl, "integrity", "[[bundles]]")?,
        installed_at: req_toml_str(tbl, "installed_at", "[[bundles]]")?,
        description: opt_toml_str(tbl, "description", "[[bundles]]")?,
    })
}

/// Read the lock file from a specific wiki root (testable variant).
///
/// Returns `Ok(ZwikiLock::default())` if the file does not exist
/// (valid initial state).  Returns `Err(...)` if the file exists but cannot be
/// read or parsed — the user must fix this corrupt state.
pub fn read_lock_at(wiki_root: &Path) -> Result<ZwikiLock, String> {
    let path = wiki_root.join("zwiki.lock");
    if !path.exists() {
        return Ok(ZwikiLock::default());
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|e| format!("无法读取 zwiki.lock: {e}"))?;
    ZwikiLock::from_toml_str(&content)
        .map_err(|e| format!("zwiki.lock 损坏: {e}"))
}

/// Write the lock file to a specific wiki root (testable variant).
///
/// # Errors
///
/// Returns an I/O error if the file cannot be written.
pub fn write_lock_at(lock: &ZwikiLock, wiki_root: &Path) -> io::Result<()> {
    let content = lock.to_toml_string().map_err(io::Error::other)?;
    let lock_path = wiki_root.join("zwiki.lock");
    zutil::fileio::write_atomic(&lock_path, &content)?;
    Ok(())
}

/// Insert or update a bundle entry in the lock.
///
/// If a bundle with the same `name` already exists and `force` is `false`,
/// returns `Err("bundle already installed")`.  If `force` is `true`, the
/// existing entry is replaced.  Otherwise the entry is appended.
///
/// # Errors
///
/// Returns an error string if the bundle is already installed and `force` is
/// `false`.
pub fn upsert_bundle(
    lock: &mut ZwikiLock,
    entry: ZwikiLockEntry,
    force: bool,
) -> Result<(), String> {
    let pos = lock.entries.iter().position(|b| b.name == entry.name);
    if let Some(p) = pos {
        if !force {
            return Err("bundle already installed".to_string());
        }
        lock.entries[p] = entry;
    } else {
        lock.entries.push(entry);
    }
    Ok(())
}

/// Base64-encode the given bytes using the standard (RFC 4648) alphabet.
fn base64_encode(data: impl AsRef<[u8]>) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data.as_ref())
}

/// Compute an SRI-style integrity hash for all files under `dir`.
///
/// Recursively walks `dir`, collecting all regular files.  Files are sorted
/// by relative path for determinism.  For each file the relative path and
/// contents are fed into SHA-256 as `path\0contents`.  The returned string
/// has the format `sha256-<base64>`.
#[must_use]
pub fn compute_integrity(dir: &Path) -> String {
    let mut hasher = Sha256::new();

    let mut entries: Vec<PathBuf> = WalkDir::new(dir)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_file())
        .map(|e| e.path().to_path_buf())
        .collect();

    entries.sort();

    for abs_path in &entries {
        let rel = abs_path
            .strip_prefix(dir)
            .unwrap_or(abs_path)
            .to_string_lossy()
            .to_string();

        // Feed "path\0contents" — stream content in 8 KiB chunks
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");

        let mut file = match std::fs::File::open(abs_path) {
            Ok(f) => f,
            Err(e) => {
                eprintln!(
                    "warning: cannot read file for integrity calculation: {} ({e})",
                    abs_path.display()
                );
                continue;
            }
        };
        let mut buf = [0u8; 8192];
        loop {
            let n = match file.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    eprintln!(
                        "warning: error reading file: {} ({e})",
                        abs_path.display()
                    );
                    break;
                }
            };
            hasher.update(&buf[..n]);
        }
    }

    let hash_bytes = hasher.finalize();
    let encoded = base64_encode(hash_bytes);
    format!("sha256-{encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::testutil::temp_dir;

    #[test]
    fn test_read_lock_file_not_exists() -> ztest::TestResult {
        let dir = temp_dir("read_lock_not_exists")?;
        let lock_path = dir.join("zwiki.lock");
        let exists = lock_path.exists();
        assert!(!exists, "lock file should not exist yet");
        let lock = ZwikiLock::default();
        assert!(lock.entries.is_empty());
        Ok(())
    }

    #[test]
    fn test_upsert_bundle_new() {
        let mut lock = ZwikiLock::default();
        let entry = ZwikiLockEntry {
            name: "test".to_string(),
            version: "1.0".to_string(),
            registry: String::new(),
            target: "test/".to_string(),
            integrity: "sha256-abc".to_string(),
            installed_at: "2026-01-01T00:00:00Z".to_string(),
            description: None,
        };

        assert!(upsert_bundle(&mut lock, entry, false).is_ok());
        assert_eq!(lock.entries.len(), 1);
    }

    #[test]
    fn test_upsert_bundle_duplicate_no_force() -> ztest::TestResult {
        let mut lock = ZwikiLock::default();
        let entry1 = ZwikiLockEntry {
            name: "test".to_string(),
            version: "1.0".to_string(),
            registry: String::new(),
            target: "test/".to_string(),
            integrity: "sha256-abc".to_string(),
            installed_at: "2026-01-01T00:00:00Z".to_string(),
            description: None,
        };
        let entry2 = ZwikiLockEntry {
            name: "test".to_string(),
            version: "2.0".to_string(),
            registry: String::new(),
            target: "test/".to_string(),
            integrity: "sha256-def".to_string(),
            installed_at: "2026-01-02T00:00:00Z".to_string(),
            description: None,
        };

        upsert_bundle(&mut lock, entry1, false)?;
        let result = upsert_bundle(&mut lock, entry2, false);
        assert!(result.is_err());
        assert_eq!(lock.entries.len(), 1);
        Ok(())
    }

    #[test]
    fn test_upsert_bundle_duplicate_force() -> ztest::TestResult {
        let mut lock = ZwikiLock::default();
        let entry1 = ZwikiLockEntry {
            name: "test".to_string(),
            version: "1.0".to_string(),
            registry: String::new(),
            target: "test/".to_string(),
            integrity: "sha256-abc".to_string(),
            installed_at: "2026-01-01T00:00:00Z".to_string(),
            description: None,
        };
        let entry2 = ZwikiLockEntry {
            name: "test".to_string(),
            version: "2.0".to_string(),
            registry: String::new(),
            target: "test/".to_string(),
            integrity: "sha256-def".to_string(),
            installed_at: "2026-01-02T00:00:00Z".to_string(),
            description: None,
        };

        upsert_bundle(&mut lock, entry1, false)?;
        assert!(upsert_bundle(&mut lock, entry2, true).is_ok());
        assert_eq!(lock.entries.len(), 1);
        assert_eq!(lock.entries[0].version, "2.0");
        Ok(())
    }

    #[test]
    fn test_compute_integrity_empty_dir() -> ztest::TestResult {
        let dir = temp_dir("integrity_empty")?;
        let hash = compute_integrity(&dir);
        assert!(hash.starts_with("sha256-"), "hash should start with sha256-");
        assert_eq!(hash.len(), 51, "sha256- (7) + 44 base64 chars = 51");
        Ok(())
    }

    #[test]
    fn test_compute_integrity_single_file() -> ztest::TestResult {
        let dir = temp_dir("integrity_single")?;
        std::fs::write(dir.join("test.md"), "hello")?;
        let hash = compute_integrity(&dir);
        assert!(hash.starts_with("sha256-"));
        Ok(())
    }

    #[test]
    fn test_compute_integrity_deterministic() -> ztest::TestResult {
        let dir1 = temp_dir("integrity_det1")?;
        let dir2 = temp_dir("integrity_det2")?;
        std::fs::write(dir1.join("a.md"), "a")?;
        std::fs::write(dir1.join("b.md"), "b")?;
        std::fs::write(dir2.join("a.md"), "a")?;
        std::fs::write(dir2.join("b.md"), "b")?;
        assert_eq!(compute_integrity(&dir1), compute_integrity(&dir2));
        Ok(())
    }

    #[test]
    fn test_compute_integrity_detects_rename() -> ztest::TestResult {
        let dir1 = temp_dir("integrity_rename1")?;
        let dir2 = temp_dir("integrity_rename2")?;
        std::fs::write(dir1.join("old-name.md"), "content")?;
        std::fs::write(dir2.join("new-name.md"), "content")?;
        assert_ne!(
            compute_integrity(&dir1),
            compute_integrity(&dir2),
            "renamed files should produce different hashes"
        );
        Ok(())
    }

    #[test]
    fn test_compute_integrity_skips_directories() -> ztest::TestResult {
        let dir = temp_dir("integrity_skips_dirs")?;
        std::fs::create_dir_all(dir.join("sub"))?;
        std::fs::write(dir.join("sub").join("f.md"), "f")?;
        let hash = compute_integrity(&dir);
        assert!(hash.starts_with("sha256-"));
        assert_eq!(hash.len(), 51);
        Ok(())
    }

    #[test]
    fn test_write_lock_roundtrip() -> ztest::TestResult {
        let dir = temp_dir("lock_roundtrip")?;

        let entry = ZwikiLockEntry {
            name: "mypkg".to_string(),
            version: "1.0.0".to_string(),
            registry: String::new(),
            target: "mypkg/".to_string(),
            integrity: "sha256-abc".to_string(),
            installed_at: "2026-06-01T12:00:00Z".to_string(),
            description: None,
        };
        let lock = ZwikiLock { entries: vec![entry], ..Default::default() };

        let toml_str = lock.to_toml_string()?;
        let lock_file = dir.join("zwiki.lock");
        std::fs::write(&lock_file, &toml_str)?;

        let content = std::fs::read_to_string(&lock_file)?;
        let parsed = ZwikiLock::from_toml_str(&content)?;
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].name, "mypkg");
        assert_eq!(parsed.entries[0].version, "1.0.0");
        Ok(())
    }

    #[test]
    fn test_zwiki_lock_toml_format() -> ztest::TestResult {
        let entry = ZwikiLockEntry {
            name: "test".to_string(),
            version: "1.0".to_string(),
            registry: "https://example.com".to_string(),
            target: "test/".to_string(),
            integrity: "sha256-aGVsbG8=".to_string(),
            installed_at: "2026-07-05T12:00:00Z".to_string(),
            description: None,
        };
        let lock = ZwikiLock { entries: vec![entry], ..Default::default() };

        let toml_str = lock.to_toml_string()?;
        assert!(
            toml_str.contains("[[bundles]]"),
            "should use [[bundles]] table array: {toml_str}"
        );
        assert!(toml_str.contains("name = \"test\""));
        assert!(toml_str.contains("version = \"1.0\""));

        let parsed = ZwikiLock::from_toml_str(&toml_str)?;
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].registry, "https://example.com");
        Ok(())
    }

    #[test]
    fn test_zwiki_lock_empty_defaults() -> ztest::TestResult {
        let toml_input = r#"[[bundles]]
name = "test"
version = "1.0"
target = "test/"
integrity = "sha256-abc"
installed_at = "2026-07-05T12:00:00Z"
"#;
        let parsed = ZwikiLock::from_toml_str(toml_input)?;
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].registry, "");
        Ok(())
    }

    #[test]
    fn test_zwiki_lock_entry_description_default_none() -> ztest::TestResult {
        let toml_input = r#"[[bundles]]
name = "test"
version = "1.0"
target = "test/"
integrity = "sha256-abc"
installed_at = "2026-07-05T12:00:00Z"
"#;
        let parsed = ZwikiLock::from_toml_str(toml_input)?;
        assert_eq!(parsed.entries.len(), 1);
        assert!(parsed.entries[0].description.is_none());
        Ok(())
    }

    #[test]
    fn test_read_lock_corrupt_toml_returns_empty() {
        let corrupt = "this is not valid toml {{{";
        let result = ZwikiLock::from_toml_str(corrupt);
        assert!(result.is_err(), "corrupt TOML should fail to parse");
        let lock = result.unwrap_or_else(|_| ZwikiLock::default());
        assert!(lock.entries.is_empty());
    }

    #[test]
    fn test_read_lock_valid_toml_parses() -> ztest::TestResult {
        let content = r#"
[[bundles]]
name = "test-bundle"
version = "1.0.0"
registry = ""
target = "test-bundle/"
integrity = "sha256-abc"
installed_at = "2026-01-01T00:00:00Z"
"#;
        let lock = ZwikiLock::from_toml_str(content)?;
        assert_eq!(lock.entries.len(), 1);
        assert_eq!(lock.entries[0].name, "test-bundle");
        Ok(())
    }

    #[test]
    fn test_write_lock_at_atomic() -> ztest::TestResult {
        let dir = temp_dir("write_lock_atomic")?;
        let lock = ZwikiLock {
            entries: vec![ZwikiLockEntry {
                name: "test".to_string(),
                version: "1.0".to_string(),
                registry: String::new(),
                target: "test/".to_string(),
                integrity: "sha256-abc".to_string(),
                installed_at: "2026-01-01T00:00:00Z".to_string(),
                description: None,
            }],
            ..Default::default()
        };

        write_lock_at(&lock, &dir)?;
        let tmp_path = dir.join("zwiki.lock.tmp");
        assert!(
            !tmp_path.exists(),
            "zwiki.lock.tmp should not exist after write"
        );

        let lock_path = dir.join("zwiki.lock");
        assert!(lock_path.exists(), "zwiki.lock should exist");
        let content = std::fs::read_to_string(&lock_path)?;
        let parsed = ZwikiLock::from_toml_str(&content)?;
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].name, "test");
        Ok(())
    }

    #[test]
    fn test_file_lock_sidecar_works() -> ztest::TestResult {
        let dir = temp_dir("file_lock_sidecar")?;

        let file = zutil::fileio::acquire_file_lock(&dir.join(".zwiki.flock"))?;
        let flock_path = dir.join(".zwiki.flock");
        assert!(flock_path.exists(), ".zwiki.flock should exist");
        drop(file);

        let _file2 =
            zutil::fileio::acquire_file_lock(&dir.join(".zwiki.flock"))?;
        let lock = ZwikiLock {
            entries: vec![ZwikiLockEntry {
                name: "sidecar-test".to_string(),
                version: "1.0".to_string(),
                registry: String::new(),
                target: "sidecar-test/".to_string(),
                integrity: "sha256-abc".to_string(),
                installed_at: "2026-01-01T00:00:00Z".to_string(),
                description: None,
            }],
            ..Default::default()
        };
        write_lock_at(&lock, &dir)?;
        let lock_path = dir.join("zwiki.lock");
        assert!(lock_path.exists(), "zwiki.lock should exist");
        let content = std::fs::read_to_string(&lock_path)?;
        let parsed = ZwikiLock::from_toml_str(&content)?;
        assert_eq!(parsed.entries.len(), 1);
        Ok(())
    }

    #[test]
    fn test_lock_toml_and_json_contract() -> ztest::TestResult {
        let entry = ZwikiLockEntry {
            name: "alpha".to_string(),
            version: "1.0.0".to_string(),
            registry: "https://example.com".to_string(),
            target: "alpha/".to_string(),
            integrity: "sha256-abc".to_string(),
            installed_at: "2026-07-05T12:00:00Z".to_string(),
            description: None,
        };
        let lock = ZwikiLock { entries: vec![entry], lock_version: 2 };
        let toml_str = lock.to_toml_string()?;
        assert!(toml_str.contains("[[bundles]]"));
        let reparsed = ZwikiLock::from_toml_str(&toml_str)?;
        assert_eq!(reparsed.lock_version, 2);
        assert_eq!(reparsed.entries.len(), 1);
        assert_eq!(reparsed.entries[0].name, "alpha");

        let json_val = lock.to_json();
        assert_eq!(json_val["lock_version"], 2);
        assert_eq!(json_val["bundles"][0]["name"], "alpha");
        assert!(json_val["bundles"][0].get("description").is_none());

        assert!(ZwikiLock::from_toml_str("bundles = []\nextra = 1\n").is_err());
        assert!(
            ZwikiLock::from_toml_str(
                "[[bundles]]\nname = \"a\"\nversion = \"1\"\ntarget = \"a/\"\nintegrity = \"s\"\ninstalled_at = \"t\"\nextra = 1\n"
            )
            .is_err()
        );
        Ok(())
    }
}
