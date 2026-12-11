//! Zero-dependency command-line parser for `ZooKeeper` CLI tools.

use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;

/// How an option accepts values on the command line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OptKind {
    /// Boolean flag (`--flag` or `-f`).
    Flag,
    /// Single-value option (`--opt val`, `--opt=val`, or `-o val`).
    Opt,
    /// Repeatable value option (`--opt a --opt b`).
    MultiOpt,
    /// Optional boolean option (`--flag` or `--flag true|false`).
    OptionalBool,
}

/// Specification of a named CLI option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OptSpec {
    /// Lookup key stored in [`Matches`].
    pub name: &'static str,
    /// Long option name without the `--` prefix.
    pub long: &'static str,
    /// Optional single-character short option name without `-`.
    pub short: Option<char>,
    /// Value-taking behavior of this option.
    pub kind: OptKind,
    /// Whether this option propagates into all nested subcommands.
    pub global: bool,
    /// Whether this option must be provided at least once.
    pub required: bool,
    /// Default value used when the option is omitted.
    pub default: Option<&'static str>,
    /// Placeholder name shown in `--help` output.
    pub value_name: Option<&'static str>,
    /// Allowed string values when non-empty.
    pub possible_values: &'static [&'static str],
    /// Help description shown in `--help` output.
    pub help: &'static str,
}

impl OptSpec {
    /// Create a boolean flag option (`--long`, optional `-short`).
    #[must_use]
    pub const fn flag(
        long: &'static str,
        short: Option<char>,
        help: &'static str,
    ) -> Self {
        Self {
            name: long,
            long,
            short,
            kind: OptKind::Flag,
            global: false,
            required: false,
            default: None,
            value_name: None,
            possible_values: &[],
            help,
        }
    }

    /// Create a single-value option (`--long <VAL>`).
    #[must_use]
    pub const fn opt(
        long: &'static str,
        short: Option<char>,
        help: &'static str,
    ) -> Self {
        Self {
            name: long,
            long,
            short,
            kind: OptKind::Opt,
            global: false,
            required: false,
            default: None,
            value_name: None,
            possible_values: &[],
            help,
        }
    }

    /// Create a repeatable value option (`--long <VAL>`).
    #[must_use]
    pub const fn multi_opt(
        long: &'static str,
        short: Option<char>,
        help: &'static str,
    ) -> Self {
        Self {
            name: long,
            long,
            short,
            kind: OptKind::MultiOpt,
            global: false,
            required: false,
            default: None,
            value_name: None,
            possible_values: &[],
            help,
        }
    }

    /// Create an optional-boolean option (`--long [true|false]`).
    #[must_use]
    pub const fn optional_bool(
        long: &'static str,
        short: Option<char>,
        help: &'static str,
    ) -> Self {
        Self {
            name: long,
            long,
            short,
            kind: OptKind::OptionalBool,
            global: false,
            required: false,
            default: None,
            value_name: None,
            possible_values: &[],
            help,
        }
    }

    /// Override the lookup key stored in [`Matches`].
    #[must_use]
    pub const fn id(mut self, name: &'static str) -> Self {
        self.name = name;
        self
    }

    /// Mark this option as global so subcommands inherit it.
    #[must_use]
    pub const fn global(mut self) -> Self {
        self.global = true;
        self
    }

    /// Mark this option as required.
    #[must_use]
    pub const fn required(mut self) -> Self {
        self.required = true;
        self
    }

    /// Set a default value used when the option is omitted.
    #[must_use]
    pub const fn default_value(mut self, default: &'static str) -> Self {
        self.default = Some(default);
        self
    }

    /// Set the value placeholder shown in `--help` output.
    #[must_use]
    pub const fn value_name(mut self, value_name: &'static str) -> Self {
        self.value_name = Some(value_name);
        self
    }

    /// Restrict accepted values to `values`.
    #[must_use]
    pub const fn possible_values(
        mut self,
        values: &'static [&'static str],
    ) -> Self {
        self.possible_values = values;
        self
    }
}

/// Construct the common global `-j, --json` flag.
#[must_use]
pub const fn opt_json() -> OptSpec {
    OptSpec::flag("json", Some('j'), "Output results in JSON format").global()
}

/// Construct the common global `--no-color` flag.
#[must_use]
pub const fn opt_no_color() -> OptSpec {
    OptSpec::flag("no-color", None, "Disable colored output").global()
}

/// Construct the common global `--db <PATH>` option.
#[must_use]
pub const fn opt_db() -> OptSpec {
    OptSpec::opt("db", None, "Path to the OpenCode SQLite database")
        .value_name("PATH")
        .global()
}

/// Construct the common global `--host` option with allowed values and default.
#[must_use]
pub const fn opt_host(
    possible_values: &'static [&'static str],
    default: Option<&'static str>,
) -> OptSpec {
    let mut spec =
        OptSpec::opt("host", None, "Restrict session lookup to a single host")
            .possible_values(possible_values)
            .global();
    if let Some(def) = default {
        spec = spec.default_value(def);
    }
    spec
}

/// Specification of a positional argument.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArgSpec {
    /// Lookup key stored in [`Matches`].
    pub name: &'static str,
    /// Whether at least one value is required.
    pub required: bool,
    /// Whether multiple trailing positional values are collected.
    pub variadic: bool,
    /// Optional explicit display name in usage/help.
    pub value_name: Option<&'static str>,
    /// Help description shown in `--help` output.
    pub help: &'static str,
}

impl ArgSpec {
    /// Create a required single positional argument.
    #[must_use]
    pub const fn required(name: &'static str, help: &'static str) -> Self {
        Self { name, required: true, variadic: false, value_name: None, help }
    }

    /// Create an optional single positional argument.
    #[must_use]
    pub const fn optional(name: &'static str, help: &'static str) -> Self {
        Self { name, required: false, variadic: false, value_name: None, help }
    }

    /// Create a variadic positional argument (`1..` when `required` is true).
    #[must_use]
    pub const fn variadic(
        name: &'static str,
        required: bool,
        help: &'static str,
    ) -> Self {
        Self { name, required, variadic: true, value_name: None, help }
    }

    /// Override the uppercase display name in usage/help.
    #[must_use]
    pub const fn value_name(mut self, value_name: &'static str) -> Self {
        self.value_name = Some(value_name);
        self
    }

    /// Display name in uppercase for help and missing-argument messages.
    fn display_name(&self) -> String {
        self.value_name
            .map_or_else(|| self.name.to_ascii_uppercase(), str::to_string)
    }
}

/// Specification of a CLI command or subcommand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandSpec {
    /// Command name as invoked on the CLI.
    pub name: &'static str,
    /// One-line summary displayed in `--help`.
    pub about: &'static str,
    /// Optional version string enabling `--version` and `-V`.
    pub version: Option<&'static str>,
    /// Whether omitting a subcommand returns a parse error.
    pub require_subcommand: bool,
    /// Options accepted by this command.
    pub options: Vec<OptSpec>,
    /// Positional arguments accepted by this command.
    pub args: Vec<ArgSpec>,
    /// Nested subcommands under this command.
    pub subcommands: Vec<Self>,
}

impl CommandSpec {
    /// Create a new command specification named `name`.
    #[must_use]
    pub const fn new(name: &'static str) -> Self {
        Self {
            name,
            about: "",
            version: None,
            require_subcommand: false,
            options: Vec::new(),
            args: Vec::new(),
            subcommands: Vec::new(),
        }
    }

    /// Set the command description displayed in `--help`.
    #[must_use]
    pub const fn about(mut self, about: &'static str) -> Self {
        self.about = about;
        self
    }

    /// Set the command version string and enable `--version` / `-V`.
    #[must_use]
    pub const fn version(mut self, version: &'static str) -> Self {
        self.version = Some(version);
        self
    }

    /// Configure whether a subcommand is required when parsing this command.
    #[must_use]
    pub const fn require_subcommand(mut self, require: bool) -> Self {
        self.require_subcommand = require;
        self
    }

    /// Add one option to this command.
    #[must_use]
    pub fn option(mut self, opt: OptSpec) -> Self {
        self.options.push(opt);
        self
    }

    /// Add multiple options to this command.
    #[must_use]
    pub fn options(mut self, opts: impl IntoIterator<Item = OptSpec>) -> Self {
        self.options.extend(opts);
        self
    }

    /// Add one positional argument to this command.
    #[must_use]
    pub fn arg(mut self, arg: ArgSpec) -> Self {
        self.args.push(arg);
        self
    }

    /// Add multiple positional arguments to this command.
    #[must_use]
    pub fn args(mut self, args: impl IntoIterator<Item = ArgSpec>) -> Self {
        self.args.extend(args);
        self
    }

    /// Add one subcommand to this command.
    #[must_use]
    pub fn subcommand(mut self, sub: Self) -> Self {
        self.subcommands.push(sub);
        self
    }

    /// Add multiple subcommands to this command.
    #[must_use]
    pub fn subcommands(mut self, subs: impl IntoIterator<Item = Self>) -> Self {
        self.subcommands.extend(subs);
        self
    }

    /// Parse process arguments from [`std::env::args_os`], skipping `argv[0]`.
    ///
    /// # Errors
    ///
    /// Returns [`ParseError`] if an argument is non-UTF-8 or fails validation.
    pub fn parse_env(&self) -> Result<ParseAction, ParseError> {
        self.parse_os(std::env::args_os().skip(1))
    }

    /// Parse an explicit sequence of [`std::ffi::OsString`] arguments.
    fn parse_os<I>(&self, args: I) -> Result<ParseAction, ParseError>
    where
        I: IntoIterator<Item = std::ffi::OsString>,
    {
        let mut raw = Vec::new();
        for os in args {
            let s = os.into_string().map_err(|bad| {
                ParseError::new(
                    ErrorKind::InvalidValue,
                    format!("non-UTF-8 argument: {}", bad.to_string_lossy()),
                )
            })?;
            raw.push(s);
        }
        self.parse(raw)
    }

    /// Parse an explicit sequence of CLI arguments (without `argv[0]`).
    ///
    /// # Errors
    ///
    /// Returns [`ParseError`] when options, arguments, or subcommands are
    /// invalid or missing.
    pub fn parse<I, S>(&self, args: I) -> Result<ParseAction, ParseError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let tokens: Vec<String> =
            args.into_iter().map(|s| s.as_ref().to_string()).collect();
        parse_command(self, &tokens, &[], &[])
    }

    /// Render formatted help text for this command.
    #[must_use]
    pub fn render_help(&self) -> String {
        render_help_with_prefix(self, &[], &[])
    }
}

/// Parsed option updates destined for ancestor global options.
#[derive(Default)]
struct GlobalUpdates {
    flags: HashMap<String, bool>,
    singles: HashMap<String, String>,
    manys: HashMap<String, Vec<String>>,
}

/// Internal parse outcome before final wrapping.
enum StepResult {
    Done(Box<Matches>, Box<GlobalUpdates>),
    Help(String),
    Version(String),
}

/// Parse `tokens` at `cmd` level with inherited `ancestors` global options
/// and `prefix` command path for help rendering.
fn parse_command(
    cmd: &CommandSpec,
    tokens: &[String],
    inherited_globals: &[&OptSpec],
    prefix: &[&str],
) -> Result<ParseAction, ParseError> {
    match parse_level(cmd, tokens, inherited_globals, prefix)? {
        StepResult::Done(matches, _) => Ok(ParseAction::Parsed(*matches)),
        StepResult::Help(text) => Ok(ParseAction::Help(text)),
        StepResult::Version(text) => Ok(ParseAction::Version(text)),
    }
}

/// Mutable state threaded through one command level's token loop.
struct LevelState<'a> {
    cmd: &'a CommandSpec,
    inherited_globals: &'a [&'a OptSpec],
    prefix: &'a [&'a str],
    matches: Matches,
    globals_out: GlobalUpdates,
    pos_idx: usize,
    seen_positional: bool,
}

fn parse_level(
    cmd: &CommandSpec,
    tokens: &[String],
    inherited_globals: &[&OptSpec],
    prefix: &[&str],
) -> Result<StepResult, ParseError> {
    let mut state = LevelState {
        cmd,
        inherited_globals,
        prefix,
        matches: Matches::default(),
        globals_out: GlobalUpdates::default(),
        pos_idx: 0,
        seen_positional: false,
    };
    let mut after_double_dash = false;
    let mut i = 0;

    while i < tokens.len() {
        let tok = &tokens[i];
        if !after_double_dash && tok == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }
        if !after_double_dash && let Some(long_part) = tok.strip_prefix("--") {
            match handle_long_token(&mut state, long_part, tokens, i)? {
                TokenFlow::Advance(next) => i = next,
                TokenFlow::Return(res) => return Ok(res),
            }
        } else if !after_double_dash && tok.starts_with('-') && tok.len() > 1 {
            match handle_short_token(&mut state, tok, tokens, i)? {
                TokenFlow::Advance(next) => i = next,
                TokenFlow::Return(res) => return Ok(res),
            }
        } else if !after_double_dash
            && !state.seen_positional
            && !cmd.subcommands.is_empty()
        {
            if let Some(res) =
                handle_subcommand_or_arg(&mut state, tok, &tokens[i + 1..])?
            {
                return Ok(res);
            }
            if state.matches.subcommand.is_some() {
                break;
            }
        } else {
            state.pos_idx =
                push_positional(cmd, tok, state.pos_idx, &mut state.matches)?;
            state.seen_positional = true;
        }
        i += 1;
    }

    finalize_level(cmd, &mut state.matches)?;
    propagate_globals_down(cmd, &mut state.matches);
    Ok(StepResult::Done(Box::new(state.matches), Box::new(state.globals_out)))
}

enum TokenFlow {
    Advance(usize),
    Return(StepResult),
}

fn handle_long_token(
    state: &mut LevelState<'_>,
    long_part: &str,
    tokens: &[String],
    idx: usize,
) -> Result<TokenFlow, ParseError> {
    if long_part == "help" {
        return Ok(TokenFlow::Return(StepResult::Help(
            render_help_with_prefix(
                state.cmd,
                state.inherited_globals,
                state.prefix,
            ),
        )));
    }
    if long_part == "version"
        && let Some(ver) = state.cmd.version
    {
        return Ok(TokenFlow::Return(StepResult::Version(format!(
            "{} {ver}",
            state.cmd.name
        ))));
    }
    let (long_name, inline_val) = match long_part.split_once('=') {
        Some((k, v)) => (k, Some(v)),
        None => (long_part, None),
    };
    if let Some(spec) = find_long_opt(state.cmd, long_name) {
        let next =
            apply_option(spec, inline_val, tokens, idx, &mut state.matches)?;
        Ok(TokenFlow::Advance(next))
    } else if let Some(spec) = find_long_in(state.inherited_globals, long_name)
    {
        let next = apply_global_option(
            spec,
            inline_val,
            tokens,
            idx,
            &mut state.globals_out,
        )?;
        Ok(TokenFlow::Advance(next))
    } else {
        Err(ParseError::new(
            ErrorKind::UnknownOption,
            format!("unknown option '--{long_name}'"),
        ))
    }
}

fn handle_short_token(
    state: &mut LevelState<'_>,
    tok: &str,
    tokens: &[String],
    idx: usize,
) -> Result<TokenFlow, ParseError> {
    let mut chars = tok[1..].chars();
    let first = chars.next().ok_or_else(|| {
        ParseError::new(ErrorKind::UnknownOption, "empty short option")
    })?;
    if chars.as_str().is_empty() {
        if first == 'h' {
            return Ok(TokenFlow::Return(StepResult::Help(
                render_help_with_prefix(
                    state.cmd,
                    state.inherited_globals,
                    state.prefix,
                ),
            )));
        }
        if first == 'V'
            && let Some(ver) = state.cmd.version
        {
            return Ok(TokenFlow::Return(StepResult::Version(format!(
                "{} {ver}",
                state.cmd.name
            ))));
        }
        if let Some(spec) = find_short_opt(state.cmd, first) {
            let next =
                apply_option(spec, None, tokens, idx, &mut state.matches)?;
            return Ok(TokenFlow::Advance(next));
        }
        if let Some(spec) = find_short_in(state.inherited_globals, first) {
            let next = apply_global_option(
                spec,
                None,
                tokens,
                idx,
                &mut state.globals_out,
            )?;
            return Ok(TokenFlow::Advance(next));
        }
        return Err(ParseError::new(
            ErrorKind::UnknownOption,
            format!("unknown option '-{first}'"),
        ));
    }

    apply_short_cluster(state, tok, tokens, idx)
}

fn handle_subcommand_or_arg(
    state: &mut LevelState<'_>,
    tok: &str,
    rest_tokens: &[String],
) -> Result<Option<StepResult>, ParseError> {
    if let Some(sub) = state.cmd.subcommands.iter().find(|s| s.name == tok) {
        let mut child_globals: Vec<&OptSpec> = state.inherited_globals.to_vec();
        child_globals.extend(state.cmd.options.iter().filter(|o| o.global));
        let mut child_prefix = state.prefix.to_vec();
        child_prefix.push(state.cmd.name);
        match parse_level(sub, rest_tokens, &child_globals, &child_prefix)? {
            StepResult::Help(text) => return Ok(Some(StepResult::Help(text))),
            StepResult::Version(text) => {
                return Ok(Some(StepResult::Version(text)));
            }
            StepResult::Done(sub_matches, sub_globals) => {
                merge_child_globals(
                    state.cmd,
                    *sub_globals,
                    &mut state.matches,
                    &mut state.globals_out,
                );
                state.matches.subcommand =
                    Some((sub.name.to_string(), sub_matches));
                return Ok(None);
            }
        }
    }
    if state.cmd.args.is_empty() {
        return Err(ParseError::new(
            ErrorKind::UnknownSubcommand,
            format!("unknown subcommand '{tok}'"),
        ));
    }
    state.pos_idx =
        push_positional(state.cmd, tok, state.pos_idx, &mut state.matches)?;
    state.seen_positional = true;
    Ok(None)
}

fn apply_short_cluster(
    state: &mut LevelState<'_>,
    tok: &str,
    tokens: &[String],
    idx: usize,
) -> Result<TokenFlow, ParseError> {
    let chars: Vec<char> = tok[1..].chars().collect();
    for (pos, &ch) in chars.iter().enumerate() {
        if ch == 'h' {
            return Ok(TokenFlow::Return(StepResult::Help(
                render_help_with_prefix(
                    state.cmd,
                    state.inherited_globals,
                    state.prefix,
                ),
            )));
        }
        if ch == 'V'
            && let Some(ver) = state.cmd.version
        {
            return Ok(TokenFlow::Return(StepResult::Version(format!(
                "{} {ver}",
                state.cmd.name
            ))));
        }
        let (spec, is_global) = if let Some(s) = find_short_opt(state.cmd, ch) {
            (s, false)
        } else if let Some(s) = find_short_in(state.inherited_globals, ch) {
            (s, true)
        } else {
            return Err(ParseError::new(
                ErrorKind::UnknownOption,
                format!("unknown option '-{ch}'"),
            ));
        };
        match spec.kind {
            OptKind::Flag => {
                if is_global {
                    apply_global_option(
                        spec,
                        None,
                        &[],
                        idx,
                        &mut state.globals_out,
                    )?;
                } else {
                    state.matches.flags.insert(spec.name.to_string(), true);
                }
            }
            OptKind::Opt | OptKind::MultiOpt | OptKind::OptionalBool => {
                let tail: String = chars[pos + 1..].iter().collect();
                let inline = (!tail.is_empty()).then_some(tail.as_str());
                let next = if is_global {
                    apply_global_option(
                        spec,
                        inline,
                        tokens,
                        idx,
                        &mut state.globals_out,
                    )?
                } else {
                    apply_option(spec, inline, tokens, idx, &mut state.matches)?
                };
                return Ok(TokenFlow::Advance(next));
            }
        }
    }
    Ok(TokenFlow::Advance(idx))
}

fn find_long_opt<'a>(cmd: &'a CommandSpec, long: &str) -> Option<&'a OptSpec> {
    cmd.options.iter().find(|opt| opt.long == long)
}

fn find_short_opt(cmd: &CommandSpec, ch: char) -> Option<&OptSpec> {
    cmd.options.iter().find(|opt| opt.short == Some(ch))
}

fn find_long_in<'a>(opts: &[&'a OptSpec], long: &str) -> Option<&'a OptSpec> {
    opts.iter().rev().copied().find(|opt| opt.long == long)
}

fn find_short_in<'a>(opts: &[&'a OptSpec], ch: char) -> Option<&'a OptSpec> {
    opts.iter().rev().copied().find(|opt| opt.short == Some(ch))
}

fn apply_global_option(
    spec: &OptSpec,
    inline_val: Option<&str>,
    tokens: &[String],
    idx: usize,
    globals_out: &mut GlobalUpdates,
) -> Result<usize, ParseError> {
    let mut scratch = Matches::default();
    let next_idx = apply_option(spec, inline_val, tokens, idx, &mut scratch)?;
    for (k, v) in scratch.flags {
        globals_out.flags.insert(k, v);
    }
    for (k, v) in scratch.singles {
        globals_out.singles.insert(k, v);
    }
    for (k, v) in scratch.manys {
        globals_out.manys.entry(k).or_default().extend(v);
    }
    Ok(next_idx)
}

fn merge_child_globals(
    cmd: &CommandSpec,
    child_globals: GlobalUpdates,
    matches: &mut Matches,
    parent_globals: &mut GlobalUpdates,
) {
    let is_own_global = |name: &str| {
        cmd.options.iter().any(|opt| opt.global && opt.name == name)
    };
    for (k, v) in child_globals.flags {
        if is_own_global(&k) {
            matches.flags.insert(k, v);
        } else {
            parent_globals.flags.insert(k, v);
        }
    }
    for (k, v) in child_globals.singles {
        if is_own_global(&k) {
            matches.singles.insert(k, v);
        } else {
            parent_globals.singles.insert(k, v);
        }
    }
    for (k, v) in child_globals.manys {
        if is_own_global(&k) {
            matches.manys.entry(k).or_default().extend(v);
        } else {
            parent_globals.manys.entry(k).or_default().extend(v);
        }
    }
}

fn propagate_globals_down(cmd: &CommandSpec, matches: &mut Matches) {
    let global_flags: Vec<String> = cmd
        .options
        .iter()
        .filter(|o| {
            o.global && matches.flags.get(o.name).copied().unwrap_or(false)
        })
        .map(|o| o.name.to_string())
        .collect();
    let global_singles: Vec<(String, String)> = cmd
        .options
        .iter()
        .filter(|o| o.global)
        .filter_map(|o| {
            matches.singles.get(o.name).map(|v| (o.name.to_string(), v.clone()))
        })
        .collect();
    let global_manys: Vec<(String, Vec<String>)> = cmd
        .options
        .iter()
        .filter(|o| o.global)
        .filter_map(|o| {
            matches.manys.get(o.name).map(|v| (o.name.to_string(), v.clone()))
        })
        .collect();

    if let Some((_, child)) = matches.subcommand.as_mut() {
        propagate_into_tree(
            child,
            &global_flags,
            &global_singles,
            &global_manys,
        );
    }
}

fn propagate_into_tree(
    node: &mut Matches,
    flags: &[String],
    singles: &[(String, String)],
    manys: &[(String, Vec<String>)],
) {
    for k in flags {
        node.flags.entry(k.clone()).or_insert(true);
    }
    for (k, v) in singles {
        node.singles.entry(k.clone()).or_insert_with(|| v.clone());
    }
    for (k, v) in manys {
        node.manys.entry(k.clone()).or_insert_with(|| v.clone());
    }
    if let Some((_, child)) = node.subcommand.as_mut() {
        propagate_into_tree(child, flags, singles, manys);
    }
}

fn push_positional(
    cmd: &CommandSpec,
    tok: &str,
    pos_idx: usize,
    matches: &mut Matches,
) -> Result<usize, ParseError> {
    let Some(arg) = cmd.args.get(pos_idx) else {
        return Err(ParseError::new(
            ErrorKind::UnexpectedArgument,
            format!("unexpected argument '{tok}'"),
        ));
    };
    if arg.variadic {
        matches
            .manys
            .entry(arg.name.to_string())
            .or_default()
            .push(tok.to_string());
        Ok(pos_idx)
    } else {
        matches.singles.insert(arg.name.to_string(), tok.to_string());
        Ok(pos_idx + 1)
    }
}

fn apply_option(
    spec: &OptSpec,
    inline_val: Option<&str>,
    tokens: &[String],
    idx: usize,
    matches: &mut Matches,
) -> Result<usize, ParseError> {
    match spec.kind {
        OptKind::Flag => {
            if let Some(val) = inline_val {
                return Err(ParseError::new(
                    ErrorKind::UnexpectedArgument,
                    format!(
                        "option '--{}' does not take a value (got '{val}')",
                        spec.long
                    ),
                ));
            }
            matches.flags.insert(spec.name.to_string(), true);
            Ok(idx)
        }
        OptKind::Opt => {
            let (val, next_idx) =
                take_opt_value(spec, inline_val, tokens, idx)?;
            validate_possible_values(spec, &val)?;
            matches.singles.insert(spec.name.to_string(), val);
            Ok(next_idx)
        }
        OptKind::MultiOpt => {
            let (val, next_idx) =
                take_opt_value(spec, inline_val, tokens, idx)?;
            validate_possible_values(spec, &val)?;
            matches.manys.entry(spec.name.to_string()).or_default().push(val);
            Ok(next_idx)
        }
        OptKind::OptionalBool => {
            let (val, next_idx) = if let Some(v) = inline_val {
                if v != "true" && v != "false" {
                    return Err(ParseError::new(
                        ErrorKind::InvalidValue,
                        format!(
                            "invalid value '{v}' for '--{}' (expected true or false)",
                            spec.long
                        ),
                    ));
                }
                (v.to_string(), idx)
            } else if let Some(next) = tokens.get(idx + 1)
                && (next == "true" || next == "false")
            {
                (next.clone(), idx + 1)
            } else {
                ("true".to_string(), idx)
            };
            matches.singles.insert(spec.name.to_string(), val);
            Ok(next_idx)
        }
    }
}

fn take_opt_value(
    spec: &OptSpec,
    inline_val: Option<&str>,
    tokens: &[String],
    idx: usize,
) -> Result<(String, usize), ParseError> {
    if let Some(v) = inline_val {
        return Ok((v.to_string(), idx));
    }
    let next = tokens.get(idx + 1).ok_or_else(|| {
        ParseError::new(
            ErrorKind::MissingRequired,
            format!("option '--{}' requires a value", spec.long),
        )
    })?;
    Ok((next.clone(), idx + 1))
}

fn validate_possible_values(
    spec: &OptSpec,
    val: &str,
) -> Result<(), ParseError> {
    if !spec.possible_values.is_empty() && !spec.possible_values.contains(&val)
    {
        return Err(ParseError::new(
            ErrorKind::InvalidValue,
            format!(
                "invalid value '{val}' for '--{}' (expected one of: {})",
                spec.long,
                spec.possible_values.join(", ")
            ),
        ));
    }
    Ok(())
}

fn finalize_level(
    cmd: &CommandSpec,
    matches: &mut Matches,
) -> Result<(), ParseError> {
    for opt in &cmd.options {
        match opt.kind {
            OptKind::Flag => {}
            OptKind::Opt | OptKind::OptionalBool => {
                if !matches.singles.contains_key(opt.name) {
                    if let Some(def) = opt.default {
                        matches
                            .singles
                            .insert(opt.name.to_string(), def.to_string());
                    } else if opt.required {
                        return Err(ParseError::new(
                            ErrorKind::MissingRequired,
                            format!("missing required option '--{}'", opt.long),
                        ));
                    }
                }
            }
            OptKind::MultiOpt => {
                let empty = matches.many(opt.name).is_empty();
                if empty && opt.required {
                    return Err(ParseError::new(
                        ErrorKind::MissingRequired,
                        format!("missing required option '--{}'", opt.long),
                    ));
                }
            }
        }
    }
    for arg in &cmd.args {
        if !arg.required {
            continue;
        }
        let missing = if arg.variadic {
            matches.many(arg.name).is_empty()
        } else {
            !matches.singles.contains_key(arg.name)
        };
        if missing {
            return Err(ParseError::new(
                ErrorKind::MissingRequired,
                format!("missing required argument <{}>", arg.display_name()),
            ));
        }
    }
    if cmd.require_subcommand && matches.subcommand.is_none() {
        return Err(ParseError::new(
            ErrorKind::MissingSubcommand,
            format!("missing required subcommand for '{}'", cmd.name),
        ));
    }
    Ok(())
}

fn render_help_with_prefix(
    cmd: &CommandSpec,
    inherited_globals: &[&OptSpec],
    prefix: &[&str],
) -> String {
    use std::fmt::Write as _;

    let mut out = String::new();
    if !cmd.about.is_empty() {
        let _ = writeln!(out, "{}\n", cmd.about);
    }

    let full_name = if prefix.is_empty() {
        cmd.name.to_string()
    } else {
        format!("{} {}", prefix.join(" "), cmd.name)
    };

    let mut usage_parts = vec![full_name];
    usage_parts.push("[OPTIONS]".to_string());
    for arg in &cmd.args {
        usage_parts.push(format_arg_label(arg));
    }
    if !cmd.subcommands.is_empty() {
        if cmd.require_subcommand {
            usage_parts.push("<COMMAND>".to_string());
        } else {
            usage_parts.push("[COMMAND]".to_string());
        }
    }
    let _ = writeln!(out, "Usage: {}", usage_parts.join(" "));

    if !cmd.subcommands.is_empty() {
        out.push_str("\nCommands:\n");
        let width =
            cmd.subcommands.iter().map(|s| s.name.len()).max().unwrap_or(0);
        for sub in &cmd.subcommands {
            if sub.about.is_empty() {
                let _ = writeln!(out, "  {}", sub.name);
            } else {
                let _ = writeln!(
                    out,
                    "  {:<width$}  {}",
                    sub.name,
                    sub.about,
                    width = width
                );
            }
        }
    }

    if !cmd.args.is_empty() {
        out.push_str("\nArguments:\n");
        let names: Vec<String> =
            cmd.args.iter().map(format_arg_label).collect();
        let width = names.iter().map(String::len).max().unwrap_or(0);
        for (arg, label) in cmd.args.iter().zip(names.iter()) {
            if arg.help.is_empty() {
                let _ = writeln!(out, "  {label}");
            } else {
                let _ = writeln!(
                    out,
                    "  {label:<width$}  {}",
                    arg.help,
                    width = width
                );
            }
        }
    }

    let all_opts = collect_help_options(cmd, inherited_globals);
    let mut opt_rows: Vec<(String, String)> = all_opts
        .into_iter()
        .map(|opt| (format_opt_label(opt), format_opt_desc(opt)))
        .collect();
    opt_rows.push(("-h, --help".to_string(), "Print help".to_string()));
    if cmd.version.is_some() {
        opt_rows
            .push(("-V, --version".to_string(), "Print version".to_string()));
    }

    out.push_str("\nOptions:\n");
    let opt_width = opt_rows.iter().map(|(l, _)| l.len()).max().unwrap_or(0);
    for (label, desc) in opt_rows {
        if desc.is_empty() {
            let _ = writeln!(out, "  {label}");
        } else {
            let _ = writeln!(out, "  {label:<opt_width$}  {desc}");
        }
    }
    out
}

fn format_arg_label(arg: &ArgSpec) -> String {
    let name = arg.display_name();
    match (arg.required, arg.variadic) {
        (true, true) => format!("<{name}>..."),
        (true, false) => format!("<{name}>"),
        (false, true) => format!("[{name}]..."),
        (false, false) => format!("[{name}]"),
    }
}

fn collect_help_options<'a>(
    cmd: &'a CommandSpec,
    inherited_globals: &[&'a OptSpec],
) -> Vec<&'a OptSpec> {
    let mut out: Vec<&'a OptSpec> = cmd.options.iter().collect();
    for g in inherited_globals {
        if !out.iter().any(|o| o.long == g.long) {
            out.push(g);
        }
    }
    out
}

fn format_opt_label(opt: &OptSpec) -> String {
    let prefix = opt.short.map_or_else(
        || format!("    --{}", opt.long),
        |ch| format!("-{ch}, --{}", opt.long),
    );
    let placeholder = opt
        .value_name
        .map_or_else(|| opt.long.to_ascii_uppercase(), str::to_string);
    match opt.kind {
        OptKind::Flag => prefix,
        OptKind::Opt | OptKind::MultiOpt => format!("{prefix} <{placeholder}>"),
        OptKind::OptionalBool => format!("{prefix} [true|false]"),
    }
}

fn format_opt_desc(opt: &OptSpec) -> String {
    let mut extras = Vec::new();
    if !opt.possible_values.is_empty() {
        extras.push(format!(
            "possible values: {}",
            opt.possible_values.join(", ")
        ));
    }
    if let Some(def) = opt.default {
        extras.push(format!("default: {def}"));
    }
    if extras.is_empty() {
        opt.help.to_string()
    } else if opt.help.is_empty() {
        format!("[{}]", extras.join("; "))
    } else {
        format!("{} [{}]", opt.help, extras.join("; "))
    }
}

/// Outcome of parsing CLI arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParseAction {
    /// Arguments parsed cleanly into [`Matches`].
    Parsed(Matches),
    /// `--help` or `-h` was requested; contains rendered help text.
    Help(String),
    /// `--version` or `-V` was requested; contains rendered version line.
    Version(String),
}

/// Classification of CLI argument parsing errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Unknown flag or option name.
    UnknownOption,
    /// Unknown subcommand name.
    UnknownSubcommand,
    /// Missing required option, positional argument, or option value.
    MissingRequired,
    /// Required subcommand was omitted.
    MissingSubcommand,
    /// Value failed allowed-value check or `FromStr` parsing.
    InvalidValue,
    /// Unexpected extra positional argument or value given to a flag.
    UnexpectedArgument,
}

/// Error returned when CLI argument parsing or value conversion fails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    kind: ErrorKind,
    message: String,
}

impl ParseError {
    /// Create a new parse error with `kind` and `message`.
    #[must_use]
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    /// Error classification.
    #[must_use]
    pub const fn kind(&self) -> ErrorKind {
        self.kind
    }

    /// Human-readable error message.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ParseError {}

/// Parsed option and positional argument values for one command level.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Matches {
    flags: HashMap<String, bool>,
    singles: HashMap<String, String>,
    manys: HashMap<String, Vec<String>>,
    subcommand: Option<(String, Box<Self>)>,
}

impl Matches {
    /// Return `true` when the boolean flag or optional-bool `name` is enabled.
    #[must_use]
    pub fn flag(&self, name: &str) -> bool {
        if self.flags.get(name).copied().unwrap_or(false) {
            return true;
        }
        self.singles.get(name).is_some_and(|v| v == "true")
    }

    /// Return the single value for option or positional argument `name`.
    #[must_use]
    pub fn opt(&self, name: &str) -> Option<&str> {
        self.singles.get(name).map(String::as_str)
    }

    /// Return the required value for option or positional argument `name`.
    ///
    /// # Errors
    ///
    /// Returns [`ErrorKind::MissingRequired`] when `name` is absent.
    pub fn req(&self, name: &str) -> Result<&str, ParseError> {
        self.opt(name).ok_or_else(|| {
            ParseError::new(
                ErrorKind::MissingRequired,
                format!(
                    "missing required argument: {}",
                    name.to_ascii_uppercase()
                ),
            )
        })
    }

    /// Parse an optional value with [`FromStr`].
    ///
    /// # Errors
    ///
    /// Returns [`ErrorKind::InvalidValue`] when the value fails to parse.
    pub fn opt_parse<T>(&self, name: &str) -> Result<Option<T>, ParseError>
    where
        T: FromStr,
        T::Err: fmt::Display,
    {
        let Some(raw) = self.opt(name) else {
            return Ok(None);
        };
        let parsed = raw.parse::<T>().map_err(|err| {
            ParseError::new(
                ErrorKind::InvalidValue,
                format!("invalid value '{raw}' for '{name}': {err}"),
            )
        })?;
        Ok(Some(parsed))
    }

    /// Parse a required value with [`FromStr`].
    ///
    /// # Errors
    ///
    /// Returns [`ErrorKind::MissingRequired`] when `name` is absent or
    /// [`ErrorKind::InvalidValue`] when it fails to parse.
    pub fn req_parse<T>(&self, name: &str) -> Result<T, ParseError>
    where
        T: FromStr,
        T::Err: fmt::Display,
    {
        let raw = self.req(name)?;
        raw.parse::<T>().map_err(|err| {
            ParseError::new(
                ErrorKind::InvalidValue,
                format!("invalid value '{raw}' for '{name}': {err}"),
            )
        })
    }

    /// Return all values collected for repeatable option or variadic arg `name`.
    #[must_use]
    pub fn many(&self, name: &str) -> &[String] {
        self.manys.get(name).map_or(&[], Vec::as_slice)
    }

    /// Return the matched subcommand name and its [`Matches`], if any.
    #[must_use]
    pub fn subcommand(&self) -> Option<(&str, &Self)> {
        self.subcommand
            .as_ref()
            .map(|(name, inner)| (name.as_str(), inner.as_ref()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestResult;

    #[test]
    fn slice1_parses_flags_and_single_options_with_equals_and_short()
    -> TestResult {
        let cmd = CommandSpec::new("app")
            .version("1.2.3")
            .option(OptSpec::flag("json", Some('j'), "JSON output"))
            .option(OptSpec::opt("output", Some('o'), "Output path"))
            .option(
                OptSpec::opt("limit", None, "Max items").default_value("50"),
            );

        let ParseAction::Parsed(m) = cmd.parse(["-j", "--output=out.txt"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("json"));
        assert_eq!(m.req("output")?, "out.txt");
        assert_eq!(m.req_parse::<usize>("limit")?, 50);

        let ParseAction::Parsed(m2) =
            cmd.parse(["-o", "a.txt", "--limit", "10"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(!m2.flag("json"));
        assert_eq!(m2.opt("output"), Some("a.txt"));
        assert_eq!(m2.opt_parse::<usize>("limit")?, Some(10));

        let ParseAction::Version(v) = cmd.parse(["--version"])? else {
            return Err("expected Version".into());
        };
        assert_eq!(v, "app 1.2.3");

        let ParseAction::Version(v_short) = cmd.parse(["-V"])? else {
            return Err("expected Version".into());
        };
        assert_eq!(v_short, "app 1.2.3");
        Ok(())
    }

    #[test]
    fn slice2_multi_opt_required_possible_values_and_optional_bool()
    -> TestResult {
        let cmd = CommandSpec::new("ztrace")
            .option(
                OptSpec::multi_opt("criterion", None, "Criteria").required(),
            )
            .option(
                OptSpec::opt("format", None, "Format")
                    .possible_values(&["jaeger", "chrome"])
                    .default_value("jaeger"),
            )
            .option(
                OptSpec::optional_bool("hook-overlays", None, "Overlays")
                    .default_value("true"),
            );

        // Missing required multi_opt fails.
        let missing = cmd
            .parse(["--format", "chrome"])
            .err()
            .ok_or("expected MissingRequired")?;
        assert_eq!(missing.kind(), ErrorKind::MissingRequired);

        // Repeatable multi_opt + OptionalBool without value => "true".
        let ParseAction::Parsed(m) = cmd.parse([
            "--criterion",
            "c1",
            "--criterion=c2",
            "--hook-overlays",
        ])?
        else {
            return Err("expected Parsed".into());
        };
        assert_eq!(m.many("criterion"), &["c1", "c2"]);
        assert_eq!(m.opt("format"), Some("jaeger"));
        assert!(m.flag("hook-overlays"));

        // OptionalBool with explicit false (both space and =).
        let ParseAction::Parsed(m_false) =
            cmd.parse(["--criterion", "c1", "--hook-overlays", "false"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(!m_false.flag("hook-overlays"));
        assert_eq!(m_false.opt("hook-overlays"), Some("false"));

        let ParseAction::Parsed(m_eq) =
            cmd.parse(["--criterion", "c1", "--hook-overlays=false"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(!m_eq.flag("hook-overlays"));

        // Invalid possible_values rejected.
        let bad = cmd
            .parse(["--criterion", "c1", "--format", "xml"])
            .err()
            .ok_or("expected InvalidValue")?;
        assert_eq!(bad.kind(), ErrorKind::InvalidValue);
        Ok(())
    }

    #[test]
    fn slice3_positional_required_optional_variadic_and_dash() -> TestResult {
        let single_cmd = CommandSpec::new("show")
            .arg(ArgSpec::required("session_id", "Session ID"))
            .arg(ArgSpec::optional("extra", "Optional note"))
            .option(OptSpec::opt("script", None, "Script path"));

        let err = single_cmd
            .parse::<[&str; 0], &str>([])
            .err()
            .ok_or("expected MissingRequired")?;
        assert_eq!(err.kind(), ErrorKind::MissingRequired);
        assert!(
            err.to_string().contains("SESSION_ID"),
            "missing error should show uppercase name: {err}"
        );

        let ParseAction::Parsed(m) =
            single_cmd.parse(["--script", "-", "ses-1"])?
        else {
            return Err("expected Parsed".into());
        };
        assert_eq!(m.req("session_id")?, "ses-1");
        assert_eq!(m.opt("extra"), None);
        assert_eq!(m.opt("script"), Some("-"));

        let ParseAction::Parsed(m2) =
            single_cmd.parse(["ses-1", "--", "--not-a-flag"])?
        else {
            return Err("expected Parsed".into());
        };
        assert_eq!(m2.req("session_id")?, "ses-1");
        assert_eq!(m2.opt("extra"), Some("--not-a-flag"));

        let variadic_cmd = CommandSpec::new("message")
            .arg(ArgSpec::variadic("id", true, "Message ID(s)"))
            .option(OptSpec::opt("session", None, "Session scope"));

        let verr = variadic_cmd
            .parse(["--session", "s1"])
            .err()
            .ok_or("expected MissingRequired")?;
        assert_eq!(verr.kind(), ErrorKind::MissingRequired);
        assert!(verr.to_string().contains("ID"));

        let ParseAction::Parsed(vm) =
            variadic_cmd.parse(["m1", "--session", "s1", "m2", "m3"])?
        else {
            return Err("expected Parsed".into());
        };
        assert_eq!(vm.many("id"), &["m1", "m2", "m3"]);
        assert_eq!(vm.opt("session"), Some("s1"));
        Ok(())
    }

    #[test]
    fn slice4_nested_subcommands_and_global_options_anywhere() -> TestResult {
        let app = CommandSpec::new("zwiki")
            .about("ZooKeeper wiki")
            .require_subcommand(true)
            .option(opt_json())
            .option(opt_db())
            .subcommand(
                CommandSpec::new("bundle")
                    .about("Bundle commands")
                    .require_subcommand(true)
                    .subcommand(
                        CommandSpec::new("install")
                            .about("Install bundle")
                            .arg(ArgSpec::required("source", "Bundle source"))
                            .option(OptSpec::flag("force", Some('f'), "Force")),
                    ),
            )
            .subcommand(
                CommandSpec::new("show")
                    .about("Show session")
                    .arg(ArgSpec::required("session_id", "Session ID")),
            );

        // Missing required subcommand fails with MissingSubcommand.
        let miss =
            app.parse(["--json"]).err().ok_or("expected MissingSubcommand")?;
        assert_eq!(miss.kind(), ErrorKind::MissingSubcommand);

        // Unknown subcommand fails with UnknownSubcommand.
        let unk =
            app.parse(["bogus"]).err().ok_or("expected UnknownSubcommand")?;
        assert_eq!(unk.kind(), ErrorKind::UnknownSubcommand);

        // Global option before subcommand: `--json show s1`
        let ParseAction::Parsed(m1) = app.parse(["--json", "show", "s1"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m1.flag("json"));
        let (sub_name, sub_m) =
            m1.subcommand().ok_or("expected show subcommand")?;
        assert_eq!(sub_name, "show");
        assert_eq!(sub_m.req("session_id")?, "s1");

        // Global option after subcommand: `show s1 --json`
        let ParseAction::Parsed(m2) = app.parse(["show", "s1", "--json"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m2.flag("json"));
        assert!(m2.subcommand().ok_or("expected show")?.1.flag("json"));

        // 2-level nested subcommand with global options between & after.
        let ParseAction::Parsed(m3) = app.parse([
            "bundle",
            "--db",
            "/tmp/a.db",
            "install",
            "src.tar.gz",
            "-j",
            "--force",
        ])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m3.flag("json"));
        assert_eq!(m3.opt("db"), Some("/tmp/a.db"));
        let (bname, bm) = m3.subcommand().ok_or("expected bundle")?;
        assert_eq!(bname, "bundle");
        let (iname, im) = bm.subcommand().ok_or("expected install")?;
        assert_eq!(iname, "install");
        assert_eq!(im.req("source")?, "src.tar.gz");
        assert!(im.flag("force"));
        assert!(im.flag("json"));
        assert_eq!(im.opt("db"), Some("/tmp/a.db"));
        Ok(())
    }

    #[test]
    fn slice5_render_help_and_subcommand_help_formatting() -> TestResult {
        let app = CommandSpec::new("zfind")
            .about("ZooKeeper session finder")
            .version("0.1.0")
            .option(opt_json())
            .option(opt_no_color())
            .option(opt_db())
            .option(opt_host(&["opencode", "pi"], None))
            .subcommand(CommandSpec::new("list").about("List sessions").option(
                OptSpec::flag("all", Some('a'), "Include sub-sessions"),
            ))
            .subcommand(
                CommandSpec::new("show")
                    .about("Show session events")
                    .arg(ArgSpec::required("session_id", "Session ID")),
            )
            .subcommand(
                CommandSpec::new("message")
                    .about("Find messages")
                    .arg(ArgSpec::variadic("id", true, "Message IDs")),
            );

        let root_help = app.render_help();
        assert!(root_help.contains("ZooKeeper session finder"), "{root_help}");
        assert!(root_help.contains("Usage: zfind"), "{root_help}");
        assert!(root_help.contains("Commands:"), "{root_help}");
        assert!(root_help.contains("list"), "{root_help}");
        assert!(root_help.contains("-j, --json"), "{root_help}");
        assert!(root_help.contains("-V, --version"), "{root_help}");

        let ParseAction::Help(show_help) = app.parse(["show", "--help"])?
        else {
            return Err("expected Help".into());
        };
        assert!(
            show_help.contains("Usage: zfind show [OPTIONS] <SESSION_ID>"),
            "{show_help}"
        );
        assert!(show_help.contains("SESSION_ID"), "{show_help}");
        assert!(show_help.contains("--json"), "{show_help}");

        let ParseAction::Help(list_help) = app.parse(["list", "-h"])? else {
            return Err("expected Help".into());
        };
        assert!(list_help.contains("-a, --all"), "{list_help}");

        let ParseAction::Help(msg_help) = app.parse(["message", "--help"])?
        else {
            return Err("expected Help".into());
        };
        assert!(msg_help.contains("<ID>..."), "{msg_help}");
        Ok(())
    }

    #[test]
    fn optional_bool_stops_before_non_bool_and_rejects_bad_inline() -> TestResult
    {
        let cmd = CommandSpec::new("steps")
            .arg(ArgSpec::required("session_id", "Session ID"))
            .option(
                OptSpec::optional_bool("hook-overlays", None, "Hook overlays")
                    .default_value("true"),
            )
            .option(OptSpec::flag("all", Some('a'), "All"));

        let ParseAction::Parsed(m1) =
            cmd.parse(["--hook-overlays", "ses-001"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m1.flag("hook-overlays"));
        assert_eq!(m1.req("session_id")?, "ses-001");

        let ParseAction::Parsed(m2) =
            cmd.parse(["ses-001", "--hook-overlays", "--all"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m2.flag("hook-overlays"));
        assert!(m2.flag("all"));

        let bad = cmd
            .parse(["ses-001", "--hook-overlays=maybe"])
            .err()
            .ok_or("expected InvalidValue")?;
        assert_eq!(bad.kind(), ErrorKind::InvalidValue);
        Ok(())
    }

    #[test]
    fn short_clusters_and_custom_ids_and_error_cases() -> TestResult {
        let cmd = CommandSpec::new("tool")
            .version("2.0")
            .options([
                opt_json(),
                opt_host(&["auto", "opencode", "pi"], Some("auto")),
            ])
            .option(OptSpec::flag("all", Some('a'), "All"))
            .option(OptSpec::opt("as", None, "Disposition").id("disposition"))
            .option(OptSpec::opt("req", Some('r'), "Required opt").required())
            .args(
                [ArgSpec::optional("item", "Item").value_name("CUSTOM_ITEM")],
            );

        // Combined short flags + attached short value + id override.
        let ParseAction::Parsed(m) =
            cmd.parse(["-ja", "-rval", "--as", "satisfied", "x"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("json"));
        assert!(m.flag("all"));
        assert_eq!(m.req("req")?, "val");
        assert_eq!(m.req("disposition")?, "satisfied");
        assert_eq!(m.opt("host"), Some("auto"));
        assert_eq!(m.opt("item"), Some("x"));

        // Flag with inline value errors.
        let flag_val = cmd
            .parse(["--json=true", "-r", "1"])
            .err()
            .ok_or("expected UnexpectedArgument")?;
        assert_eq!(flag_val.kind(), ErrorKind::UnexpectedArgument);

        // Unknown long and short options error.
        let unk_long =
            cmd.parse(["--nope"]).err().ok_or("expected UnknownOption")?;
        assert_eq!(unk_long.kind(), ErrorKind::UnknownOption);
        let unk_short =
            cmd.parse(["-z"]).err().ok_or("expected UnknownOption")?;
        assert_eq!(unk_short.kind(), ErrorKind::UnknownOption);

        // Missing value for option errors.
        let miss_val =
            cmd.parse(["--req"]).err().ok_or("expected MissingRequired")?;
        assert_eq!(miss_val.kind(), ErrorKind::MissingRequired);

        // Missing required option errors.
        let miss_req =
            cmd.parse(["-j"]).err().ok_or("expected MissingRequired")?;
        assert_eq!(miss_req.kind(), ErrorKind::MissingRequired);

        // Extra unexpected positional arg errors.
        let extra = cmd
            .parse(["-r", "1", "one", "two"])
            .err()
            .ok_or("expected UnexpectedArgument")?;
        assert_eq!(extra.kind(), ErrorKind::UnexpectedArgument);

        // FromStr parse failure in opt_parse / req_parse.
        let ParseAction::Parsed(m_num) = cmd.parse(["-r", "not_a_num"])? else {
            return Err("expected Parsed".into());
        };
        let bad_opt = m_num
            .opt_parse::<usize>("req")
            .err()
            .ok_or("expected InvalidValue")?;
        assert_eq!(bad_opt.kind(), ErrorKind::InvalidValue);
        let bad_req = m_num
            .req_parse::<usize>("req")
            .err()
            .ok_or("expected InvalidValue")?;
        assert_eq!(bad_req.kind(), ErrorKind::InvalidValue);
        assert_ne!(bad_req.message(), "");
        assert_eq!(bad_req.to_string(), bad_req.message());
        assert!(m_num.opt_parse::<usize>("missing")?.is_none());

        // Help in cluster (-jh) and version in cluster (-jV).
        let ParseAction::Help(_) = cmd.parse(["-jh"])? else {
            return Err("expected Help".into());
        };
        let ParseAction::Version(v) = cmd.parse(["-jV"])? else {
            return Err("expected Version".into());
        };
        assert_eq!(v, "tool 2.0");

        let help = cmd.render_help();
        assert!(help.contains("[CUSTOM_ITEM]"), "{help}");
        assert!(help.contains("possible values: auto, opencode, pi"), "{help}");
        assert!(help.contains("default: auto"), "{help}");
        Ok(())
    }

    #[test]
    fn coverage_edges_subcommands_globals_help_and_os_args() -> TestResult {
        let app = CommandSpec::new("root")
            .require_subcommand(true)
            .option(opt_json())
            .option(OptSpec::multi_opt("tag", Some('t'), "").global())
            .option(OptSpec::optional_bool("verbose", Some('v'), ""))
            .subcommands([CommandSpec::new("leaf")
                .version("0.9")
                .arg(ArgSpec::variadic("items", false, ""))
                .option(OptSpec::flag("local", Some('l'), ""))
                .subcommand(CommandSpec::new("deep"))]);

        // Help renders `<COMMAND>`, empty descriptions, `[ITEMS]...`, `[true|false]`.
        let root_help = app.render_help();
        assert!(root_help.contains("<COMMAND>"), "{root_help}");
        assert!(root_help.contains("[true|false]"), "{root_help}");

        let ParseAction::Help(leaf_help) = app.parse(["leaf", "--help"])?
        else {
            return Err("expected Help".into());
        };
        assert!(leaf_help.contains("[ITEMS]..."), "{leaf_help}");

        // Subcommand version bubbling.
        let ParseAction::Version(v) = app.parse(["leaf", "-V"])? else {
            return Err("expected Version".into());
        };
        assert_eq!(v, "leaf 0.9");

        // Global short cluster, global multi_opt across 2 levels, hybrid positional fallback.
        let ParseAction::Parsed(m) =
            app.parse(["leaf", "-jl", "-talpha", "deep", "-t", "beta"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("json"));
        assert_eq!(m.many("tag"), &["alpha", "beta"]);
        let (_, lm) = m.subcommand().ok_or("expected leaf")?;
        assert!(lm.flag("local"));
        assert_eq!(lm.many("tag"), &["alpha", "beta"]);
        let (_, dm) = lm.subcommand().ok_or("expected deep")?;
        assert_eq!(dm.many("tag"), &["alpha", "beta"]);

        // Hybrid command with both subcommands and positional args takes positional when non-subcommand.
        let ParseAction::Parsed(m_pos) = app.parse(["leaf", "pos1"])? else {
            return Err("expected Parsed".into());
        };
        let (_, lm_pos) = m_pos.subcommand().ok_or("expected leaf")?;
        assert_eq!(lm_pos.many("items"), &["pos1"]);
        assert!(lm_pos.req("missing_key").is_err());

        // Short cluster error paths: unknown flag in cluster, missing value at tail of cluster.
        assert_eq!(
            app.parse(["-jz"]).err().ok_or("err")?.kind(),
            ErrorKind::UnknownOption
        );
        assert_eq!(
            app.parse(["-jt"]).err().ok_or("err")?.kind(),
            ErrorKind::MissingRequired
        );
        // OptionalBool in short cluster (`-vfalse`).
        let ParseAction::Parsed(m_v) = app.parse(["-vfalse", "leaf", "p"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(!m_v.flag("verbose"));

        // `parse_os` handles valid UTF-8 and rejects invalid UTF-8 on Unix.
        let ParseAction::Parsed(parsed_os) = app.parse_os([
            std::ffi::OsString::from("leaf"),
            std::ffi::OsString::from("x"),
        ])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(parsed_os.subcommand().is_some());

        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt as _;
            let bad = std::ffi::OsString::from_vec(vec![0xff, 0xfe]);
            let err =
                app.parse_os([bad]).err().ok_or("expected InvalidValue")?;
            assert_eq!(err.kind(), ErrorKind::InvalidValue);
        }
        Ok(())
    }

    #[test]
    fn short_cluster_trailing_space_separated_values() -> TestResult {
        let app = CommandSpec::new("app")
            .option(opt_json())
            .option(OptSpec::opt("gopt", Some('g'), "Global opt").global())
            .option(OptSpec::optional_bool("verbose", Some('v'), "Verbose"))
            .subcommand(
                CommandSpec::new("sub")
                    .option(OptSpec::flag("all", Some('a'), "All"))
                    .option(OptSpec::opt("out", Some('o'), "Output"))
                    .option(OptSpec::multi_opt("item", Some('m'), "Items"))
                    .arg(ArgSpec::optional("pos", "Positional")),
            );

        // Local Opt at end of short cluster with space-separated value.
        let ParseAction::Parsed(m1) =
            app.parse(["sub", "-ao", "out.json", "arg1"])?
        else {
            return Err("expected Parsed".into());
        };
        let (_, sm1) = m1.subcommand().ok_or("expected sub")?;
        assert!(sm1.flag("all"));
        assert_eq!(sm1.opt("out"), Some("out.json"));
        assert_eq!(sm1.opt("pos"), Some("arg1"));

        // Local MultiOpt at end of short cluster with space-separated value.
        let ParseAction::Parsed(m2) =
            app.parse(["sub", "-am", "x", "-am", "y"])?
        else {
            return Err("expected Parsed".into());
        };
        let (_, sm2) = m2.subcommand().ok_or("expected sub")?;
        assert!(sm2.flag("all"));
        assert_eq!(sm2.many("item"), &["x", "y"]);

        // Global Opt at end of short cluster with space-separated value.
        let ParseAction::Parsed(m3) =
            app.parse(["-jg", "global.json", "sub"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m3.flag("json"));
        assert_eq!(m3.opt("gopt"), Some("global.json"));
        let (_, sm3) = m3.subcommand().ok_or("expected sub")?;
        assert_eq!(sm3.opt("gopt"), Some("global.json"));

        // Inherited global Opt in subcommand cluster with space-separated value.
        let ParseAction::Parsed(m4) =
            app.parse(["sub", "-ag", "sub-global.json"])?
        else {
            return Err("expected Parsed".into());
        };
        assert_eq!(m4.opt("gopt"), Some("sub-global.json"));
        let (_, sm4) = m4.subcommand().ok_or("expected sub")?;
        assert!(sm4.flag("all"));
        assert_eq!(sm4.opt("gopt"), Some("sub-global.json"));

        // OptionalBool at end of short cluster with space-separated false.
        let ParseAction::Parsed(m5) =
            app.parse(["-jv", "false", "sub", "p1"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m5.flag("json"));
        assert!(!m5.flag("verbose"));
        assert_eq!(m5.opt("verbose"), Some("false"));
        let (_, sm5) = m5.subcommand().ok_or("expected sub")?;
        assert_eq!(sm5.opt("pos"), Some("p1"));

        // Missing values at end of cluster still return MissingRequired.
        for bad in [&["sub", "-ao"][..], &["sub", "-am"][..], &["-jg"][..]] {
            let err = app.parse(bad).err().ok_or("expected MissingRequired")?;
            assert_eq!(err.kind(), ErrorKind::MissingRequired);
        }
        Ok(())
    }

    #[test]
    fn variadic_positional_prevents_subcommand_dispatch() -> TestResult {
        let app = CommandSpec::new("root").require_subcommand(true).subcommand(
            CommandSpec::new("leaf")
                .arg(ArgSpec::variadic("items", false, "Items"))
                .subcommand(CommandSpec::new("deep")),
        );

        // First token matching subcommand still dispatches to subcommand.
        let ParseAction::Parsed(m_sub) = app.parse(["leaf", "deep"])? else {
            return Err("expected Parsed".into());
        };
        let (_, lm_sub) = m_sub.subcommand().ok_or("expected leaf")?;
        assert!(lm_sub.subcommand().is_some());
        assert_eq!(lm_sub.many("items"), [] as [String; 0]);

        // Once a variadic positional is accepted, a subsequent token with the
        // same name as a subcommand stays a positional argument.
        let ParseAction::Parsed(m_pos) =
            app.parse(["leaf", "pos1", "deep", "pos2"])?
        else {
            return Err("expected Parsed".into());
        };
        let (_, lm_pos) = m_pos.subcommand().ok_or("expected leaf")?;
        assert!(lm_pos.subcommand().is_none());
        assert_eq!(lm_pos.many("items"), &["pos1", "deep", "pos2"]);
        Ok(())
    }
}
