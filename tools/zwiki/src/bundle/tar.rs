//! Tar archive creation and safe extraction utilities.

use std::collections::HashSet;
use std::io;
use std::path::{Component, Path, PathBuf};

use flate2::{Compression, write::GzEncoder};
use tar::Builder;
use walkdir::WalkDir;

use zutil::fileio;

// ---------------------------------------------------------------------------
// Safe tar extraction — prevents path traversal, decompression bombs, and
// unsupported entry types
// ---------------------------------------------------------------------------

/// Maximum cumulative unpacked bytes across all entries in a single archive.
/// Set to 5× the compressed body limit (256 MiB) for a 1.25 GiB ceiling.
const MAX_UNPACKED_SIZE: u64 = super::http::MAX_BUNDLE_SIZE * 5;

/// Extract a tar archive safely, skipping entries with absolute paths or `..`
/// components that would escape `dest`.
///
/// The cumulative `MAX_UNPACKED_SIZE` check also protects against Linux tmpfs
/// exhaustion — `TempDir::new()` may use a RAM-backed `/tmp` with limited size.
pub fn safe_unpack<R: io::Read>(
    archive: &mut tar::Archive<R>,
    dest: &Path,
) -> io::Result<()> {
    let mut total_unpacked: u64 = 0;

    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?;

        // Deny absolute paths and path traversal
        if path.is_absolute()
            || path.components().any(|c| c == Component::ParentDir)
        {
            let display_path = path.display().to_string();
            eprintln!("警告: 跳过可疑路径: {display_path}");
            continue;
        }

        // Deny non-regular-file, non-directory entry types (FIFO, char/block
        // devices, and implementation-defined continuous type).
        let entry_type = entry.header().entry_type();
        if entry_type.is_fifo()
            || entry_type.is_character_special()
            || entry_type.is_block_special()
            || entry_type == tar::EntryType::Continuous
        {
            eprintln!("警告: 跳过不支持的条目类型: {entry_type:?}");
            continue;
        }

        // Deny symlinks and hardlinks with absolute or traversal targets
        if (entry_type.is_symlink() || entry_type.is_hard_link())
            && let Ok(Some(link_name)) = entry.link_name()
            && (link_name.is_absolute()
                || link_name.components().any(|c| c == Component::ParentDir))
        {
            let display = link_name.display().to_string();
            eprintln!("警告: 跳过可疑链接目标: {display}");
            continue;
        }

        // Decompression bomb defense: track cumulative unpacked size
        let entry_size = entry.header().size()?;
        if entry_size > 0 {
            total_unpacked = total_unpacked.saturating_add(entry_size);
            if total_unpacked > MAX_UNPACKED_SIZE {
                return Err(io::Error::other("unpacked size exceeds limit"));
            }
        }

        entry.unpack_in(dest)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Recursive directory copy helper
// ---------------------------------------------------------------------------

/// Recursively copy all files from `src` to `dst`, preserving relative paths.
///
/// If `skip_root_bundle` is `true`, the file `bundle.toml` at the root of `src`
/// is skipped (useful for the install step where `bundle.toml` is copied
/// separately).
pub fn copy_recursive(
    src: &Path,
    dst: &Path,
    skip_root_bundle: bool,
) -> io::Result<()> {
    for entry in WalkDir::new(src).into_iter().filter_map(Result::ok) {
        let rel =
            entry.path().strip_prefix(src).unwrap_or_else(|_| entry.path());
        if skip_root_bundle && rel == Path::new("bundle.toml") {
            continue;
        }
        let target = dst.join(rel);
        if entry.file_type().is_dir() {
            std::fs::create_dir_all(&target)?;
            continue;
        }
        if entry.file_type().is_file() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Export file collection
// ---------------------------------------------------------------------------

/// Collect files matching include/exclude globs relative to `bundle_dir`.
///
/// # Errors
///
/// Returns `Err(String)` if a glob pattern is invalid, fails to match any files,
/// or encounters an I/O error during matching.
pub fn collect_export_files(
    bundle_dir: &Path,
    include: &[String],
    exclude: &[String],
    use_json: bool,
) -> Result<Vec<PathBuf>, String> {
    let mut files: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let canonical_bundle = bundle_dir
        .canonicalize()
        .map_err(|e| format!("cannot resolve bundle directory: {e}"))?;

    for pattern in include {
        let full_pattern =
            bundle_dir.join(pattern).to_string_lossy().to_string();
        let glob_result = glob::glob(&full_pattern)
            .map_err(|e| format!("invalid glob pattern '{pattern}': {e}"))?;

        let mut matches: Vec<PathBuf> = Vec::new();
        for entry in glob_result {
            let p = entry.map_err(|e| {
                let msg = if use_json {
                    format!("glob error for '{pattern}': {e}")
                } else {
                    format!("glob 错误 '{pattern}': {e}")
                };
                eprintln!("{msg}");
                msg
            })?;
            if p.is_file() {
                matches.push(p);
            }
        }

        if matches.is_empty() {
            return Err(format!("include glob '{pattern}' matched no files"));
        }

        for p in matches {
            if seen.insert(p.clone()) {
                // Reject files outside bundle_dir (path traversal defense)
                if let Ok(canonical) = p.canonicalize()
                    && !canonical.starts_with(&canonical_bundle)
                {
                    eprintln!(
                        "{}",
                        if use_json {
                            format!(
                                "skipping out-of-bounds file: {}",
                                p.display()
                            )
                        } else {
                            format!("跳过越界文件: {}", p.display())
                        }
                    );
                    continue;
                }
                files.push(p);
            }
        }
    }

    // --- Apply exclude globs ---
    let mut excluded: HashSet<PathBuf> = HashSet::new();
    for pattern in exclude {
        let full_pattern =
            bundle_dir.join(pattern).to_string_lossy().to_string();
        if let Ok(entries) = glob::glob(&full_pattern) {
            for entry in entries.flatten() {
                excluded.insert(entry);
            }
        }
    }
    files.retain(|f| !excluded.contains(f));

    files.sort();
    Ok(files)
}

// ---------------------------------------------------------------------------
// Tar archive creation
// ---------------------------------------------------------------------------

/// Append all matching export files to a tar archive.
fn add_files_to_tar_archive<W: std::io::Write>(
    tar: &mut Builder<GzEncoder<W>>,
    bundle_dir: &Path,
    files: &[PathBuf],
    use_json: bool,
) -> io::Result<()> {
    for abs_path in files {
        let relative_path =
            abs_path.strip_prefix(bundle_dir).unwrap_or(abs_path);
        let mut src_file = std::fs::File::open(abs_path).map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!("cannot open '{}': {e}", abs_path.display())
                } else {
                    format!("无法打开 '{}': {e}", abs_path.display())
                }
            );
            e
        })?;

        let metadata = src_file.metadata().map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!(
                        "cannot read metadata for '{}': {e}",
                        abs_path.display()
                    )
                } else {
                    format!("无法读取文件信息 '{}': {e}", abs_path.display())
                }
            );
            e
        })?;

        let mut header = tar::Header::new_gnu();
        header.set_path(relative_path).map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!(
                        "tar header error for '{}': {e}",
                        relative_path.display()
                    )
                } else {
                    format!("tar 头错误 '{}': {e}", relative_path.display())
                }
            );
            e
        })?;
        header.set_size(metadata.len());
        header.set_mode(0o644);
        header.set_cksum();
        tar.append(&header, &mut src_file).map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!(
                        "tar append error for '{}': {e}",
                        relative_path.display()
                    )
                } else {
                    format!("tar 添加错误 '{}': {e}", relative_path.display())
                }
            );
            e
        })?;
    }
    Ok(())
}

/// Create a tar.gz archive at `output_path` containing `bundle.toml` and
/// the given `files` (with paths relative to `bundle_dir`).
///
/// The tar.gz is written to a temporary file first then atomically renamed,
/// so a process interruption cannot leave a half-written archive at the
/// destination path.
pub fn write_tar_gz(
    output_path: &str,
    bundle_dir: &Path,
    manifest_content: &str,
    files: &[PathBuf],
    use_json: bool,
) -> io::Result<()> {
    let final_path = Path::new(output_path);

    fileio::write_atomic_stream(final_path, |file| {
        let encoder = GzEncoder::new(file, Compression::default());
        let mut tar = Builder::new(encoder);

        // Add bundle.toml first
        {
            let mut header = tar::Header::new_gnu();
            header.set_path("bundle.toml").map_err(|e| {
                eprintln!(
                    "{}",
                    if use_json {
                        format!("tar header error: {e}")
                    } else {
                        format!("tar 头错误: {e}")
                    }
                );
                e
            })?;
            header.set_size(manifest_content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append(&header, manifest_content.as_bytes()).map_err(|e| {
                eprintln!(
                    "{}",
                    if use_json {
                        format!("tar append error: {e}")
                    } else {
                        format!("tar 添加错误: {e}")
                    }
                );
                e
            })?;
        }

        // Add all collected files (filter out bundle.toml — already added above)
        let filtered: Vec<PathBuf> = files
            .iter()
            .filter(|f| {
                f.strip_prefix(bundle_dir)
                    .map_or(true, |rel| rel != Path::new("bundle.toml"))
            })
            .cloned()
            .collect();
        add_files_to_tar_archive(&mut tar, bundle_dir, &filtered, use_json)?;

        let encoder = tar.into_inner().map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!("tar finalize error: {e}")
                } else {
                    format!("tar 完成错误: {e}")
                }
            );
            e
        })?;
        encoder.finish().map_err(|e| {
            eprintln!(
                "{}",
                if use_json {
                    format!("gzip finalize error: {e}")
                } else {
                    format!("gzip 完成错误: {e}")
                }
            );
            e
        })?;

        Ok(())
    })
    .map_err(|e| {
        eprintln!(
            "{}",
            if use_json {
                format!("cannot write output archive: {e}")
            } else {
                format!("无法写入输出归档: {e}")
            }
        );
        e
    })?;

    Ok(())
}

// ---------------------------------------------------------------------------
// Test helpers (shared across bundle submodules)
// ---------------------------------------------------------------------------

/// Build raw tar.gz bytes for testing path traversal rejection.
#[cfg(test)]
fn build_tar_header(
    path: &str,
    size: u64,
    mode: [u8; 8],
    typeflag: u8,
    link_target: Option<&str>,
) -> [u8; 512] {
    let mut hdr = [0u8; 512];
    let name = path.as_bytes();
    let n = name.len().min(99);
    hdr[..n].copy_from_slice(&name[..n]);
    hdr[100..108].copy_from_slice(&mode);
    hdr[108..116].copy_from_slice(b"0000000\0");
    hdr[116..124].copy_from_slice(b"0000000\0");
    let size_str = format!("{size:011o}");
    hdr[124..135].copy_from_slice(size_str.as_bytes());
    hdr[135] = b'\0';
    hdr[136..148].copy_from_slice(b"00000000000\0");
    hdr[156] = typeflag;
    if let Some(target) = link_target {
        let link = target.as_bytes();
        let ln = link.len().min(99);
        hdr[157..157 + ln].copy_from_slice(&link[..ln]);
    }
    hdr[257..262].copy_from_slice(b"ustar");
    for b in &mut hdr[148..156] {
        *b = b' ';
    }
    let sum: u32 = hdr.iter().map(|&b| u32::from(b)).sum();
    let chk = format!("{sum:06o}");
    hdr[148..154].copy_from_slice(chk.as_bytes());
    hdr[154] = b'\0';
    hdr[155] = b' ';
    hdr
}

#[cfg(test)]
fn gzip_bytes(raw: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Write;
    let mut compressed = Vec::new();
    let mut encoder = GzEncoder::new(&mut compressed, Compression::default());
    encoder.write_all(raw)?;
    encoder.finish()?;
    Ok(compressed)
}

#[cfg(test)]
fn append_tar_file(raw: &mut Vec<u8>, path: &str, content: &[u8]) {
    let hdr =
        build_tar_header(path, content.len() as u64, *b"0000644\0", b'0', None);
    raw.extend_from_slice(&hdr);
    raw.extend_from_slice(content);
    let pad = (512 - (content.len() % 512)) % 512;
    raw.extend(std::iter::repeat_n(0u8, pad));
}

/// Unlike `Builder::append_data`, this does NOT validate the entry path,
/// so we can test `safe_unpack` with truly malicious archives.
#[cfg(test)]
pub fn raw_tar_gz(path: &str, content: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut raw = Vec::new();
    append_tar_file(&mut raw, path, content);
    raw.extend(std::iter::repeat_n(0u8, 1024));
    gzip_bytes(&raw)
}

/// Build raw tar.gz bytes for a single symlink entry (typeflag '2').
/// The entry has no content data (symlinks have size = 0).
#[cfg(test)]
pub fn raw_tar_symlink_gz(
    path: &str,
    link_target: &str,
) -> std::io::Result<Vec<u8>> {
    let mut raw = Vec::new();
    let hdr = build_tar_header(path, 0, *b"0000777\0", b'2', Some(link_target));
    raw.extend_from_slice(&hdr);
    raw.extend(std::iter::repeat_n(0u8, 1024));
    gzip_bytes(&raw)
}

/// Build raw tar.gz bytes with a symlink entry followed by a regular file
/// entry at the same path.  This simulates the classic tar symlink attack.
#[cfg(test)]
pub fn raw_tar_symlink_and_file_gz(
    symlink_path: &str,
    symlink_target: &str,
    file_path: &str,
    file_content: &[u8],
) -> std::io::Result<Vec<u8>> {
    let mut raw = Vec::new();
    let hdr = build_tar_header(
        symlink_path,
        0,
        *b"0000777\0",
        b'2',
        Some(symlink_target),
    );
    raw.extend_from_slice(&hdr);
    append_tar_file(&mut raw, file_path, file_content);
    raw.extend(std::iter::repeat_n(0u8, 1024));
    gzip_bytes(&raw)
}

/// Build raw tar.gz bytes with multiple file entries (paths limited to 99
/// characters).  Each entry is a regular file (typeflag '0').  This is useful
/// for creating valid bundle archives in integration tests.
#[cfg(test)]
pub fn raw_multi_tar_gz(entries: &[(&str, &[u8])]) -> std::io::Result<Vec<u8>> {
    let mut raw = Vec::new();
    for (path, content) in entries {
        append_tar_file(&mut raw, path, content);
    }
    raw.extend(std::iter::repeat_n(0u8, 1024));
    gzip_bytes(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::testutil::temp_dir;
    use flate2::read::GzDecoder;

    #[test]
    fn test_copy_recursive_copies_files() -> ztest::TestResult {
        let src = temp_dir("copy_recursive_src")?;
        let dst = temp_dir("copy_recursive_dst")?;

        std::fs::create_dir_all(src.join("subdir"))?;
        std::fs::write(src.join("a.md"), "a")?;
        std::fs::write(src.join("subdir").join("b.md"), "b")?;
        std::fs::write(
            src.join("bundle.toml"),
            "[package]\nname = \"test\"\n",
        )?;

        copy_recursive(&src, &dst, false)?;
        assert!(dst.join("a.md").exists());
        assert!(dst.join("subdir").join("b.md").exists());
        assert!(dst.join("bundle.toml").exists());
        Ok(())
    }

    #[test]
    fn test_copy_recursive_skips_root_bundle_toml() -> ztest::TestResult {
        let src = temp_dir("copy_recursive_skip")?;
        let dst = temp_dir("copy_recursive_skip_dst")?;

        std::fs::write(src.join("a.md"), "a")?;
        std::fs::write(
            src.join("bundle.toml"),
            "[package]\nname = \"test\"\n",
        )?;

        copy_recursive(&src, &dst, true)?;
        assert!(dst.join("a.md").exists());
        assert!(!dst.join("bundle.toml").exists());
        Ok(())
    }

    #[test]
    fn test_safe_unpack_rejects_path_traversal() -> ztest::TestResult {
        let bytes = raw_tar_gz("../../../etc/passwd", b"hack")?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let entries: Vec<_> =
            std::fs::read_dir(dest.path())?.filter_map(Result::ok).collect();
        assert!(
            entries.is_empty(),
            "no files should be extracted from a traversal-only tar"
        );
        Ok(())
    }

    #[test]
    fn test_safe_unpack_rejects_absolute_path() -> ztest::TestResult {
        let bytes = raw_tar_gz("/tmp/evil.txt", b"bad")?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let entries: Vec<_> =
            std::fs::read_dir(dest.path())?.filter_map(Result::ok).collect();
        assert!(entries.is_empty(), "absolute-path entries should be skipped");
        Ok(())
    }

    #[test]
    fn test_safe_unpack_allows_safe_paths() -> ztest::TestResult {
        let bytes = raw_tar_gz("pages/hello.md", b"hello")?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let safe_path = dest.path().join("pages/hello.md");
        assert!(safe_path.exists(), "safe relative path should be extracted");
        assert_eq!(
            std::fs::read_to_string(&safe_path)?,
            "hello",
            "extracted content should match"
        );
        Ok(())
    }

    #[test]
    fn test_safe_unpack_rejects_symlink_traversal_target() -> ztest::TestResult
    {
        let bytes = raw_tar_symlink_gz("safe_link.txt", "../escape")?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let entries: Vec<_> =
            std::fs::read_dir(dest.path())?.filter_map(Result::ok).collect();
        assert!(
            entries.is_empty(),
            "symlink with traversal target should be skipped"
        );
        Ok(())
    }

    #[test]
    fn test_safe_unpack_rejects_symlink_with_absolute_target()
    -> ztest::TestResult {
        let bytes = raw_tar_symlink_gz("safe_link.txt", "/etc/passwd")?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let entries: Vec<_> =
            std::fs::read_dir(dest.path())?.filter_map(Result::ok).collect();
        assert!(
            entries.is_empty(),
            "symlink with absolute target should be skipped"
        );
        Ok(())
    }

    #[test]
    fn test_safe_unpack_allows_symlink_with_safe_target() -> ztest::TestResult {
        let bytes = raw_tar_symlink_and_file_gz(
            "safe_link.txt",
            "safe_target.txt",
            "safe_target.txt",
            b"target content",
        )?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let symlink_path = dest.path().join("safe_link.txt");
        assert!(
            symlink_path.exists(),
            "symlink with safe target should be extracted"
        );
        assert_eq!(
            symlink_path.read_link()?,
            Path::new("safe_target.txt"),
            "symlink target should match"
        );

        let target_path = dest.path().join("safe_target.txt");
        assert!(target_path.exists(), "target file should be extracted");
        assert_eq!(
            std::fs::read_to_string(&target_path)?,
            "target content",
            "target file content should match"
        );
        Ok(())
    }

    #[test]
    fn test_safe_unpack_rejects_symlink_attack_chain() -> ztest::TestResult {
        let bytes = raw_tar_symlink_and_file_gz(
            "safe_link",
            "../escape",
            "safe_link",
            b"pwned",
        )?;

        let dest = tempfile::tempdir()?;
        let decoder = GzDecoder::new(bytes.as_slice());
        let mut archive = tar::Archive::new(decoder);
        safe_unpack(&mut archive, dest.path())?;

        let safe_path = dest.path().join("safe_link");
        assert!(
            safe_path.exists(),
            "regular file should be extracted after symlink skip"
        );
        assert_eq!(
            std::fs::read_to_string(&safe_path)?,
            "pwned",
            "regular file content should match"
        );

        let escape_path = dest.path().join("../escape");
        assert!(
            !escape_path.exists(),
            "no file should be created outside dest via symlink"
        );
        Ok(())
    }

    #[test]
    fn test_write_tar_gz_returns_err_on_unwritable_path() -> ztest::TestResult {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir()?;
        let manifest = "[package]\nname = \"test\"\nversion = \"1.0\"\n\n[export]\ninclude = []\n";

        std::fs::set_permissions(dir.path(), PermissionsExt::from_mode(0o444))?;

        let output_path = dir.path().join("out.tar.gz");
        let result = write_tar_gz(
            &output_path.to_string_lossy(),
            dir.path(),
            manifest,
            &[],
            false,
        );

        let _ = std::fs::set_permissions(
            dir.path(),
            PermissionsExt::from_mode(0o755),
        );

        assert!(
            result.is_err(),
            "write_tar_gz should return Err on unwritable path"
        );
        Ok(())
    }

    #[test]
    fn test_export_creates_tar_gz() -> ztest::TestResult {
        let dir = temp_dir("export_test")?;
        let bundle_toml = r#"
[package]
name = "test-export-bundle"
version = "1.0.0"

[export]
include = ["pages/**/*.md"]
"#;
        std::fs::write(dir.join("bundle.toml"), bundle_toml)?;

        std::fs::create_dir_all(dir.join("pages"))?;
        std::fs::write(dir.join("pages").join("hello.md"), "# Hello")?;
        std::fs::write(dir.join("pages").join("world.md"), "# World")?;

        let output_path = dir.join("test-output.tar.gz");
        let manifest_content =
            std::fs::read_to_string(dir.join("bundle.toml"))?;
        let files = collect_export_files(
            &dir,
            &["pages/**/*.md".to_string()],
            &[],
            false,
        )?;
        write_tar_gz(
            &output_path.to_string_lossy(),
            &dir,
            &manifest_content,
            &files,
            false,
        )?;

        assert!(output_path.exists(), "tar.gz should exist at {output_path:?}");

        let file = std::fs::File::open(&output_path)?;
        let decoder = GzDecoder::new(file);
        let mut archive = tar::Archive::new(decoder);
        let entries: Vec<String> = archive
            .entries()?
            .filter_map(|e| {
                e.ok().and_then(|e| {
                    e.path().ok().map(|p| p.to_string_lossy().to_string())
                })
            })
            .collect();

        assert!(
            entries.contains(&"bundle.toml".to_string()),
            "archive should contain bundle.toml: {entries:?}"
        );
        assert!(
            entries.contains(&"pages/hello.md".to_string()),
            "archive should contain pages/hello.md: {entries:?}"
        );
        assert!(
            entries.contains(&"pages/world.md".to_string()),
            "archive should contain pages/world.md: {entries:?}"
        );
        Ok(())
    }

    #[test]
    fn test_collect_export_files_excludes_and_rejects_bad_globs()
    -> ztest::TestResult {
        let dir = temp_dir("tar_collect_edges")?;
        std::fs::create_dir_all(dir.join("pages"))?;
        std::fs::write(dir.join("pages/keep.md"), "# Keep")?;
        std::fs::write(dir.join("pages/skip.md"), "# Skip")?;

        let files = collect_export_files(
            &dir,
            &["pages/*.md".to_string()],
            &["pages/skip.md".to_string()],
            false,
        )?;
        assert_eq!(files.len(), 1);
        assert!(files[0].ends_with("keep.md"));

        assert!(
            collect_export_files(&dir, &["[bad".to_string()], &[], true)
                .is_err()
        );
        assert!(
            collect_export_files(&dir, &["[bad".to_string()], &[], false)
                .is_err()
        );
        assert!(
            collect_export_files(
                &dir,
                &["pages/*.md".to_string()],
                &["[bad".to_string()],
                true
            )
            .is_ok()
        );
        assert!(
            collect_export_files(
                &dir,
                &["pages/*.md".to_string()],
                &["[bad".to_string()],
                false
            )
            .is_ok()
        );
        assert!(
            collect_export_files(
                &dir,
                &["no_such/*.md".to_string()],
                &[],
                false
            )
            .is_err()
        );
        Ok(())
    }
}
