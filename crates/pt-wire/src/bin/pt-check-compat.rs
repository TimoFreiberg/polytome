use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use pt_wire::compat::{check_compatibility, LoadedSchemas};

/// Standalone Polytoken 0.10.4 wire parity verifier for `pt-wire`.
#[derive(Debug, Parser)]
#[command(name = "pt-check-compat", version)]
struct Cli {
    /// Path to the `polytoken` binary to extract live JSON schemas from.
    #[arg(long, default_value = "/Users/timo/.nix-profile/bin/polytoken")]
    polytoken: PathBuf,

    /// Optional directory containing pre-exported JSON schema files
    /// (`openapi.json`, `outpost-openapi.json`, `sync-event-schema.json`,
    /// `event-schema.json`, `fleet-event-schema.json`, `tools.json`,
    /// `slash-commands.json`, `tui-command-actions.json`).
    /// When set, takes precedence over `--polytoken`.
    #[arg(long)]
    schemas_dir: Option<PathBuf>,
}

fn main() -> ExitCode {
    let cli = Cli::parse();

    let loaded = match &cli.schemas_dir {
        Some(dir) => LoadedSchemas::from_dir(dir),
        None => LoadedSchemas::from_polytoken_bin(&cli.polytoken),
    };

    let schemas = match loaded {
        Ok(s) => s,
        Err(err) => {
            eprintln!("pt-check-compat error loading schemas: {err}");
            return ExitCode::from(2);
        }
    };

    match check_compatibility(&schemas) {
        Ok(report) => {
            print!("{}", report.format_human());
            if report.is_compatible() {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Err(err) => {
            eprintln!("pt-check-compat error evaluating schemas: {err}");
            ExitCode::from(2)
        }
    }
}
