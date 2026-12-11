//! Tool-level assets embedded in the binary: page templates and the OKF
//! schema document.
//!
//! These are part of the tool, not of any bundle, so they are compiled in
//! via `include_str!` and can never drift from the running binary.

/// Page types that have an embedded template, in display order.
pub const TEMPLATE_TYPES: &[&str] =
    &["concept", "entity", "source", "analysis", "synthesis"];

/// The embedded OKF schema document (`SCHEMA.md`).
pub const SCHEMA: &str = include_str!("../assets/SCHEMA.md");

/// Return the embedded page template for `page_type`.
#[must_use]
pub fn template(page_type: &str) -> Option<&'static str> {
    match page_type {
        "concept" => Some(include_str!("../assets/templates/concept.md")),
        "entity" => Some(include_str!("../assets/templates/entity.md")),
        "source" => Some(include_str!("../assets/templates/source.md")),
        "analysis" => Some(include_str!("../assets/templates/analysis.md")),
        "synthesis" => Some(include_str!("../assets/templates/synthesis.md")),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ztest::TestResult;
    use zwiki::document::PageDocument;

    #[test]
    fn test_template_covers_every_declared_type() {
        for page_type in TEMPLATE_TYPES {
            assert!(
                template(page_type).is_some(),
                "missing template for {page_type}"
            );
        }
    }

    /// Every template is a complete page, and rendering it changes no byte,
    /// so `template` shows the same text `page create` writes.
    #[test]
    fn test_template_renders_unchanged() -> TestResult {
        for page_type in TEMPLATE_TYPES {
            let content = template(page_type).ok_or("missing template")?;
            let document = PageDocument::parse(content)?;
            assert_eq!(document.metadata.page_type, *page_type);
            let rendered = document.render()?;
            assert_eq!(rendered, content, "{page_type} drifts from the model");
        }
        Ok(())
    }

    #[test]
    fn test_template_round_trip_is_idempotent() -> TestResult {
        for page_type in TEMPLATE_TYPES {
            let content = template(page_type).ok_or("missing template")?;
            let once = PageDocument::parse(content)?.render()?;
            let twice = PageDocument::parse(&once)?.render()?;
            assert_eq!(once, twice, "{page_type} is not idempotent");
        }
        Ok(())
    }

    #[test]
    fn test_template_unknown_type_is_none() {
        assert!(template("nope").is_none());
    }

    /// The lifecycle guidance block belongs to the template contract:
    /// `page create` fills the fields and keeps the guidance as written.
    #[test]
    fn test_template_keeps_the_lifecycle_guidance() -> TestResult {
        for page_type in TEMPLATE_TYPES {
            let content = template(page_type).ok_or("missing template")?;
            assert!(content.contains("# supersedes:\n"), "{page_type}");
        }
        Ok(())
    }

    /// Guidance lines are comments, so they never become page fields.
    #[test]
    fn test_template_guidance_is_not_parsed_as_fields() -> TestResult {
        for page_type in TEMPLATE_TYPES {
            let content = template(page_type).ok_or("missing template")?;
            let document = PageDocument::parse(content)?;
            let metadata = &document.metadata;

            assert_eq!(metadata.supersedes, None, "{page_type}");
            assert_eq!(metadata.superseded_by, None, "{page_type}");
            assert_eq!(metadata.contradictions, None, "{page_type}");
            assert!(metadata.extensions.is_empty(), "{page_type}");
        }
        Ok(())
    }

    #[test]
    fn test_schema_is_embedded() {
        assert!(SCHEMA.starts_with("# Wiki Schema"));
    }
}
