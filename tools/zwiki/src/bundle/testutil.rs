//! Shared test helpers for bundle tests.

#![cfg(test)]

use std::path::{Path, PathBuf};

use zutil::cli::{OptSpec, ParseAction};

use crate::bundle::args::{BundleCommand, bundle_command_spec};
use crate::bundle::lock;
use crate::bundle::manifest;
use crate::wiki::{self, Page};

/// Helper to parse `BundleCommand` subcommands in tests.
pub struct BundleTestParser {
    /// Parsed bundle subcommand.
    pub cmd: BundleCommand,
}

impl BundleTestParser {
    /// Parse a `["bundle", ...]` argument slice using `zutil::cli`.
    ///
    /// # Errors
    ///
    /// Returns an error if parsing fails or help/version was requested.
    pub fn try_parse_from<I, S>(args: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut iter = args.into_iter();
        let first = iter.next();
        let rest: Vec<String> = match first {
            Some(ref s) if s.as_ref() == "bundle" => {
                iter.map(|a| a.as_ref().to_string()).collect()
            }
            Some(s) => std::iter::once(s.as_ref().to_string())
                .chain(iter.map(|a| a.as_ref().to_string()))
                .collect(),
            None => Vec::new(),
        };
        let spec = bundle_command_spec()
            .option(OptSpec::flag("json", None, "Output as JSON").global());
        match spec.parse(rest).map_err(|e| e.to_string())? {
            ParseAction::Parsed(m) => {
                let cmd = BundleCommand::from_matches(&m)
                    .map_err(|e| e.to_string())?;
                Ok(Self { cmd })
            }
            ParseAction::Help(h) | ParseAction::Version(h) => Err(h),
        }
    }
}

/// Write a fixture, resolving timestamp placeholders to the current time.
///
/// # Errors
///
/// Returns an I/O error if writing the file fails.
pub fn w(path: PathBuf, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let content = content.replace("{{timestamp}}", &now);
    std::fs::write(path, content)
}

/// Write a page file, creating parent directories, and return its path.
///
/// # Errors
///
/// Returns an I/O error if creating directories or writing the file fails.
pub fn write_page(
    wiki_root: &Path,
    rel: &str,
    content: &str,
) -> std::io::Result<PathBuf> {
    let path = wiki_root.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, content)?;
    Ok(path)
}

/// Create a temp wiki root holding `files` and return it with the pages.
///
/// # Errors
///
/// Returns an error if creating the temp dir, writing files, or parsing
/// any fixture fails.
pub fn setup_wiki(
    dir_name: &str,
    files: &[(&str, &str)],
) -> Result<(PathBuf, Vec<Page>), Box<dyn std::error::Error>> {
    let dir = temp_dir(dir_name)?;
    let mut pages = Vec::new();
    for (rel, content) in files {
        let path = write_page(&dir, rel, content)?;
        let page = wiki::read_page_at(&path, &dir)?;
        pages.push(page);
    }
    Ok((dir, pages))
}

// Re-export the shared unique-temp-dir helper so existing
// `use crate::bundle::testutil::temp_dir;` imports keep working.
pub use ztest::temp_dir;

/// Build a valid bundle manifest with the given name.
#[must_use]
pub fn valid_manifest_with_name(name: &str) -> manifest::BundleManifest {
    manifest::BundleManifest {
        package: manifest::PackageSection {
            name: name.to_string(),
            version: "1.0.0".to_string(),
            okf_version: "0.1".to_string(),
            registry: None,
            description: None,
        },
        export: manifest::ExportSection {
            include: vec!["*.md".to_string()],
            exclude: Vec::new(),
        },
    }
}

/// Set up a test environment for partial lock update tests.
/// Creates the wiki root directory, writes a lock file with two entries,
/// and creates the target directories (with bundle-b's target made
/// read-only to simulate an install error).
/// Returns `(wiki_root, target_b_path)`.
///
/// # Errors
///
/// Returns an error if directory creation, lock serialization, or permission
/// updates fail.
pub fn setup_partial_lock_env(
    port_a: u16,
    port_b: u16,
) -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
    use std::os::unix::fs::PermissionsExt;
    let wiki_root = temp_dir("update_partial_lock")?;
    let entry_a = lock::ZwikiLockEntry {
        name: "bundle-a".to_string(),
        version: "1.0.0".to_string(),
        registry: format!("http://127.0.0.1:{port_a}"),
        target: "bundle-a/".to_string(),
        integrity: "sha256-abc".to_string(),
        installed_at: "2026-01-01T00:00:00Z".to_string(),
        description: None,
    };
    let entry_b = lock::ZwikiLockEntry {
        name: "bundle-b".to_string(),
        version: "1.0.0".to_string(),
        registry: format!("http://127.0.0.1:{port_b}"),
        target: "bundle-b/".to_string(),
        integrity: "sha256-def".to_string(),
        installed_at: "2026-01-01T00:00:00Z".to_string(),
        description: None,
    };
    let lock = lock::ZwikiLock {
        entries: vec![entry_a, entry_b],
        ..Default::default()
    };
    std::fs::write(wiki_root.join("zwiki.lock"), lock.to_toml_string()?)?;
    std::fs::create_dir_all(wiki_root.join("bundle-a"))?;
    std::fs::create_dir_all(&wiki_root)?;
    let target_b = wiki_root.join("bundle-b");
    std::fs::create_dir_all(&target_b)?;
    std::fs::set_permissions(&target_b, PermissionsExt::from_mode(0o444))?;
    Ok((wiki_root, target_b))
}

/// Start a local HTTP server that serves a static bundle manifest and
/// tar.gz for the duration of the test.  `max_requests` controls how many
/// HTTP requests the server handles before exiting.
/// Returns `(port, join_handle)`.
///
/// # Errors
///
/// Returns an I/O error if binding the local TCP listener fails.
pub fn serve_update_bundle(
    bundle_toml: &'static [u8],
    tar_gz: Vec<u8>,
    max_requests: usize,
) -> std::io::Result<(u16, std::thread::JoinHandle<()>)> {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();

    let handle = std::thread::spawn(move || {
        for mut stream in listener.incoming().take(max_requests).flatten() {
            let mut buf = [0u8; 4096];
            if stream.read(&mut buf).is_err() {
                break;
            }
            let request = String::from_utf8_lossy(&buf);
            let (body, content_type) = if request.contains("bundle.toml") {
                (bundle_toml.to_vec(), "text/plain")
            } else {
                (tar_gz.clone(), "application/gzip")
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Length: {}\r\n\
                 Content-Type: {content_type}\r\n\
                 Connection: close\r\n\
                 \r\n",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        }
    });

    Ok((port, handle))
}

pub const DOC_M0: &str = "---\ntitle: Doc\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Doc Content\n\nThis document has enough text to pass the health and lint checks that zwiki runs during bundle installation. It contains well over one hundred characters.\n";
pub const RDM0: &str = "---\ntitle: Readme\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Readme\n\nThis readme has enough text to pass the health and lint checks that zwiki runs during bundle installation. It contains well over one hundred characters.\n";
pub const IDX0: &str = "---\ntitle: Index\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Index\n\n- [Doc](doc.md)\n- [Readme](readme.md)\n";
pub const DOC_U0: &str = "---\ntitle: Doc\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Updated Doc Content\n\nThis document has been updated to test force reinstall. It has enough text to pass health and lint checks during reinstall.\n";
pub const NEW_M0: &str = "---\ntitle: New\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# New File\n\nThis new file is added during the force reinstall test step. It has enough text to pass health and lint checks.\n";
pub const IDX_U0: &str = "---\ntitle: Index\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Index\n\n- [Doc](doc.md)\n- [Readme](readme.md)\n- [New](new.md)\n";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_bundle_test_parser_edge_cases() {
        assert!(BundleTestParser::try_parse_from(["list"]).is_ok());
        assert!(BundleTestParser::try_parse_from(["--help"]).is_err());
        assert!(BundleTestParser::try_parse_from(Vec::<&str>::new()).is_err());
    }
}
