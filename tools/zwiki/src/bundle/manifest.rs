//! Bundle manifest — `bundle.toml` data model and validation.

use std::collections::HashSet;

use crate::bundle::{
    opt_toml_str, opt_toml_str_list, reject_unknown_toml_fields, req_toml_str,
    req_toml_str_list, req_toml_table,
};

// ---------------------------------------------------------------------------
// Severity — three-tier validation
// ---------------------------------------------------------------------------

/// Validation severity level.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Severity {
    /// Hard error that rejects the operation.
    Fatal,
    /// Non-blocking issue that the user should be aware of.
    Warning,
}

/// A single validation result.
#[derive(Debug, Clone)]
pub struct ValidationError {
    /// Severity of the validation issue.
    pub severity: Severity,
    /// Dot-separated field path where the issue occurred.
    pub field: String,
    /// Human-readable error message.
    pub message: String,
}

// ---------------------------------------------------------------------------
// BundleManifest — data model
// ---------------------------------------------------------------------------

/// The top-level bundle manifest.
#[derive(Debug, Clone)]
pub struct BundleManifest {
    /// Package identity and metadata (`[package]`).
    pub package: PackageSection,
    /// Export file filter patterns (`[export]`).
    pub export: ExportSection,
}

/// `[package]` section of the bundle manifest.
#[derive(Debug, Clone)]
pub struct PackageSection {
    /// Bundle package name.
    pub name: String,
    /// Semantic version string.
    pub version: String,
    /// OKF schema version (defaults to `"0.1"`).
    pub okf_version: String,
    /// Optional source registry URL.
    pub registry: Option<String>,
    /// Optional human-readable description.
    pub description: Option<String>,
}

/// `[export]` section of the bundle manifest.
#[derive(Debug, Clone)]
pub struct ExportSection {
    /// Glob patterns for files to include in exported archives.
    pub include: Vec<String>,
    /// Glob patterns for files to exclude from exported archives.
    pub exclude: Vec<String>,
}

#[must_use]
fn default_okf_version() -> String {
    "0.1".to_string()
}

impl BundleManifest {
    /// Parse a `BundleManifest` from TOML text with strict field validation.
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
            &["package", "export"],
            "bundle manifest",
        )?;

        let pkg_tbl = req_toml_table(&root, "package", "bundle manifest")?;
        reject_unknown_toml_fields(
            pkg_tbl,
            &["name", "version", "okf_version", "registry", "description"],
            "[package]",
        )?;
        let package = PackageSection {
            name: req_toml_str(pkg_tbl, "name", "[package]")?,
            version: req_toml_str(pkg_tbl, "version", "[package]")?,
            okf_version: opt_toml_str(pkg_tbl, "okf_version", "[package]")?
                .unwrap_or_else(default_okf_version),
            registry: opt_toml_str(pkg_tbl, "registry", "[package]")?,
            description: opt_toml_str(pkg_tbl, "description", "[package]")?,
        };

        let exp_tbl = req_toml_table(&root, "export", "bundle manifest")?;
        reject_unknown_toml_fields(
            exp_tbl,
            &["include", "exclude"],
            "[export]",
        )?;
        let export = ExportSection {
            include: req_toml_str_list(exp_tbl, "include", "[export]")?,
            exclude: opt_toml_str_list(exp_tbl, "exclude", "[export]")?,
        };

        Ok(Self { package, export })
    }

    /// Serialize this manifest into pretty-printed TOML text.
    ///
    /// # Errors
    ///
    /// Returns an error if TOML serialization fails.
    pub fn to_toml_string(&self) -> Result<String, String> {
        let mut pkg = toml::Table::new();
        pkg.insert(
            "name".to_string(),
            toml::Value::String(self.package.name.clone()),
        );
        pkg.insert(
            "version".to_string(),
            toml::Value::String(self.package.version.clone()),
        );
        pkg.insert(
            "okf_version".to_string(),
            toml::Value::String(self.package.okf_version.clone()),
        );
        if let Some(ref registry) = self.package.registry {
            pkg.insert(
                "registry".to_string(),
                toml::Value::String(registry.clone()),
            );
        }
        if let Some(ref desc) = self.package.description {
            pkg.insert(
                "description".to_string(),
                toml::Value::String(desc.clone()),
            );
        }

        let mut exp = toml::Table::new();
        exp.insert(
            "include".to_string(),
            toml::Value::Array(
                self.export
                    .include
                    .iter()
                    .cloned()
                    .map(toml::Value::String)
                    .collect(),
            ),
        );
        exp.insert(
            "exclude".to_string(),
            toml::Value::Array(
                self.export
                    .exclude
                    .iter()
                    .cloned()
                    .map(toml::Value::String)
                    .collect(),
            ),
        );

        let mut root = toml::Table::new();
        root.insert("package".to_string(), toml::Value::Table(pkg));
        root.insert("export".to_string(), toml::Value::Table(exp));
        toml::to_string_pretty(&root).map_err(|e| e.to_string())
    }

    /// Convert this manifest into a JSON value preserving the output schema.
    #[must_use]
    pub fn to_json(&self) -> serde_json::Value {
        let mut pkg = serde_json::Map::new();
        pkg.insert(
            "name".to_string(),
            serde_json::Value::String(self.package.name.clone()),
        );
        pkg.insert(
            "version".to_string(),
            serde_json::Value::String(self.package.version.clone()),
        );
        pkg.insert(
            "okf_version".to_string(),
            serde_json::Value::String(self.package.okf_version.clone()),
        );
        pkg.insert(
            "registry".to_string(),
            self.package
                .registry
                .as_ref()
                .map_or(serde_json::Value::Null, |r| {
                    serde_json::Value::String(r.clone())
                }),
        );
        if let Some(ref desc) = self.package.description {
            pkg.insert(
                "description".to_string(),
                serde_json::Value::String(desc.clone()),
            );
        }

        serde_json::json!({
            "package": serde_json::Value::Object(pkg),
            "export": {
                "include": self.export.include,
                "exclude": self.export.exclude,
            },
        })
    }
    /// Validate the manifest, returning a list of all issues found.
    ///
    /// Two-tier severity: **Fatal** rejects the operation, **Warning** is a
    /// non-blocking advisory.
    ///
    /// When `use_json` is `true`, messages are in English (locale-stable for
    /// JSON consumers); when `false`, messages are in Chinese.
    #[must_use]
    pub fn validate(&self, use_json: bool) -> Vec<ValidationError> {
        let mut errors: Vec<ValidationError> = Vec::new();

        check_fatal_errors(&self.package, &self.export, use_json, &mut errors);

        if self.package.okf_version.trim() != "0.1" {
            errors.push(ValidationError {
                severity: Severity::Warning,
                field: "package.okf_version".to_string(),
                message: if use_json {
                    format!(
                        "okf_version '{}' is not recommended, use '0.1'",
                        self.package.okf_version
                    )
                } else {
                    format!(
                        "不推荐的 okf_version '{}'，建议使用 '0.1'",
                        self.package.okf_version
                    )
                },
            });
        }

        append_duplicate_include_errors(
            &self.export.include,
            &mut errors,
            use_json,
        );

        errors
    }
}

/// Check fatal-level validation errors on the bundle manifest.
fn check_fatal_errors(
    package: &PackageSection,
    export: &ExportSection,
    use_json: bool,
    errors: &mut Vec<ValidationError>,
) {
    if package.name.trim().is_empty() {
        errors.push(ValidationError {
            severity: Severity::Fatal,
            field: "package.name".to_string(),
            message: if use_json {
                "bundle name must not be empty".to_string()
            } else {
                "包名称不能为空".to_string()
            },
        });
    }

    check_path_traversal(&package.name, "package.name", use_json, errors);
    check_reserved_name(&package.name, use_json, errors);

    if package.version.trim().is_empty() {
        errors.push(ValidationError {
            severity: Severity::Fatal,
            field: "package.version".to_string(),
            message: if use_json {
                "bundle version must not be empty".to_string()
            } else {
                "包版本不能为空".to_string()
            },
        });
    }

    check_path_traversal(&package.version, "package.version", use_json, errors);

    if export.include.is_empty() {
        errors.push(ValidationError {
            severity: Severity::Fatal,
            field: "export.include".to_string(),
            message: if use_json {
                "export include patterns must not be empty".to_string()
            } else {
                "导出包含规则不能为空".to_string()
            },
        });
    }
}

/// Reject a bundle name that collides with a reserved wiki system
/// directory.  Page discovery filters those directories out everywhere, so
/// such a bundle would install but stay permanently invisible.
fn check_reserved_name(
    name: &str,
    use_json: bool,
    errors: &mut Vec<ValidationError>,
) {
    if !crate::wiki::EXCLUDED_DIRS.contains(&name) {
        return;
    }
    errors.push(ValidationError {
        severity: Severity::Fatal,
        field: "package.name".to_string(),
        message: if use_json {
            format!("bundle name '{name}' is a reserved system directory")
        } else {
            format!("包名称 '{name}' 是保留的系统目录，不能用作 bundle 名称")
        },
    });
}

/// Check a manifest field value for path traversal characters.
/// Returns a Fatal `ValidationError` if the value contains path separators
/// or `..` components.
fn check_path_traversal(
    value: &str,
    field: &str,
    use_json: bool,
    errors: &mut Vec<ValidationError>,
) {
    // Check for path separators or `..` as a complete path component.
    let has_traversal = value.contains('/')
        || value.contains('\\')
        || value.split('/').any(|c| c == "..")
        || value.split('\\').any(|c| c == "..");
    if !has_traversal {
        return;
    }
    let (msg_en, msg_zh) = match field {
        "package.name" => (
            "bundle name must not contain path separators or '..'",
            "包名称不能包含路径分隔符或 '..'",
        ),
        "package.version" => (
            "bundle version must not contain path separators or '..'",
            "包版本不能包含路径分隔符或 '..'",
        ),
        _ => (
            "value must not contain path separators or '..'",
            "值不能包含路径分隔符或 '..'",
        ),
    };
    errors.push(ValidationError {
        severity: Severity::Fatal,
        field: field.to_string(),
        message: if use_json { msg_en.to_string() } else { msg_zh.to_string() },
    });
}

/// Check for duplicate entries in the `export.include` list and append
/// warning-level errors to `errors`.
fn append_duplicate_include_errors(
    include: &[String],
    errors: &mut Vec<ValidationError>,
    use_json: bool,
) {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut duplicates: Vec<&str> = Vec::new();
    for pattern in include {
        if !seen.insert(pattern) {
            duplicates.push(pattern);
        }
    }
    if !duplicates.is_empty() {
        let dup_list = duplicates.join(", ");
        errors.push(ValidationError {
            severity: Severity::Warning,
            field: "export.include".to_string(),
            message: if use_json {
                format!(
                    "export.include contains duplicate patterns: {dup_list}"
                )
            } else {
                format!("export.include 包含重复的导出模式: {dup_list}")
            },
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_manifest() -> BundleManifest {
        BundleManifest {
            package: PackageSection {
                name: "test-bundle".to_string(),
                version: "0.1.0".to_string(),
                okf_version: "0.1".to_string(),
                registry: None,
                description: None,
            },
            export: ExportSection {
                include: vec!["pages/**/*.md".to_string()],
                exclude: Vec::new(),
            },
        }
    }

    #[test]
    fn test_validate_ok() {
        let m = valid_manifest();
        let errors = m.validate(false);
        assert!(errors.is_empty());
    }

    #[test]
    fn test_deserialize_rejects_unknown_package_fields() {
        // An unknown `[package]` field must fail loudly rather than being
        // silently ignored.
        let result = BundleManifest::from_toml_str(
            "[package]\nname = \"core\"\nversion = \"0.1.0\"\n\
             kind = \"team\"\n\n[export]\ninclude = [\"**/*\"]\n",
        );
        assert!(result.is_err(), "unknown [package] field must fail to parse");
    }

    #[test]
    fn test_validate_empty_name_fatal() {
        let mut m = valid_manifest();
        m.package.name = String::new();
        let errors = m.validate(false);
        assert!(errors.iter().any(
            |e| e.severity == Severity::Fatal && e.field == "package.name"
        ));
    }

    #[test]
    fn test_validate_empty_version_fatal() {
        let mut m = valid_manifest();
        m.package.version = "   ".to_string();
        let errors = m.validate(false);
        assert!(
            errors.iter().any(|e| e.severity == Severity::Fatal
                && e.field == "package.version")
        );
    }

    #[test]
    fn test_validate_empty_include_fatal() {
        let mut m = valid_manifest();
        m.export.include.clear();
        let errors = m.validate(false);
        assert!(
            errors.iter().any(|e| e.severity == Severity::Fatal
                && e.field == "export.include")
        );
    }

    #[test]
    fn test_validate_wrong_okf_version_warning() {
        let mut m = valid_manifest();
        m.package.okf_version = "0.2".to_string();
        let errors = m.validate(false);
        assert!(errors.iter().any(|e| e.severity == Severity::Warning
            && e.field == "package.okf_version"));
    }

    #[test]
    fn test_default_okf_version() {
        assert_eq!(default_okf_version(), "0.1");
    }

    #[test]
    fn test_validate_duplicate_include_warning() {
        let mut m = valid_manifest();
        m.export.include = vec![
            "*.md".to_string(),
            "*.md".to_string(),
            "pages/**".to_string(),
        ];
        let errors = m.validate(false);
        let dup_warnings: Vec<&ValidationError> = errors
            .iter()
            .filter(|e| {
                e.severity == Severity::Warning && e.field == "export.include"
            })
            .collect();
        assert_eq!(dup_warnings.len(), 1);
        assert!(dup_warnings[0].message.contains("重复"));
    }

    #[test]
    fn test_validate_name_with_slash_fatal() {
        let mut m = valid_manifest();
        m.package.name = "foo/bar".to_string();
        let errors = m.validate(false);
        assert!(errors.iter().any(
            |e| e.severity == Severity::Fatal && e.field == "package.name"
        ));
    }

    #[test]
    fn test_validate_name_with_backslash_fatal() {
        let mut m = valid_manifest();
        m.package.name = "foo\\bar".to_string();
        let errors = m.validate(false);
        assert!(errors.iter().any(
            |e| e.severity == Severity::Fatal && e.field == "package.name"
        ));
    }

    #[test]
    fn test_validate_name_with_dotdot_fatal() {
        let mut m = valid_manifest();
        m.package.name = "../foo".to_string();
        let errors = m.validate(false);
        assert!(errors.iter().any(
            |e| e.severity == Severity::Fatal && e.field == "package.name"
        ));
    }

    #[test]
    fn test_manifest_toml_and_json_roundtrip() -> ztest::TestResult {
        let raw = r#"
[package]
name = "core"
version = "1.2.3"
registry = "https://example.com"

[export]
include = ["**/*.md"]
"#;
        let parsed = BundleManifest::from_toml_str(raw)?;
        assert_eq!(parsed.package.name, "core");
        assert_eq!(parsed.package.version, "1.2.3");
        assert_eq!(parsed.package.okf_version, "0.1");
        assert_eq!(
            parsed.package.registry.as_deref(),
            Some("https://example.com")
        );
        assert_eq!(parsed.package.description, None);
        assert_eq!(parsed.export.include, vec!["**/*.md"]);
        assert_eq!(parsed.export.exclude, Vec::<String>::new());

        let toml_out = parsed.to_toml_string()?;
        let reparsed = BundleManifest::from_toml_str(&toml_out)?;
        assert_eq!(reparsed.package.name, "core");
        assert_eq!(reparsed.package.okf_version, "0.1");

        let json_val = parsed.to_json();
        assert_eq!(json_val["package"]["name"], "core");
        assert!(json_val["package"].get("description").is_none());
        assert_eq!(json_val["package"]["registry"], "https://example.com");

        let unknown_top = BundleManifest::from_toml_str(
            "[package]\nname = \"a\"\nversion = \"1\"\n[export]\ninclude = [\"*\"]\n[extra]\nx = 1\n",
        );
        assert!(unknown_top.is_err());

        let unknown_export = BundleManifest::from_toml_str(
            "[package]\nname = \"a\"\nversion = \"1\"\n[export]\ninclude = [\"*\"]\nbogus = 1\n",
        );
        assert!(unknown_export.is_err());
        Ok(())
    }
}
