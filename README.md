# Polytome

Desktop workbench for [Polytoken](https://github.com/TimoFreiberg/polytoken) sessions on macOS (Apple Silicon).

## Install (macOS arm64)

```bash
curl -fsSL https://raw.githubusercontent.com/TimoFreiberg/polytome/main/scripts/install-macos.sh | bash
```

By default this installs `Polytome.app` into `/Applications` (or `~/Applications` if `/Applications` is not writable). You can override the destination or pin a version:

```bash
INSTALL_DIR="$HOME/Applications" POLYTOME_VERSION=v0.1.1 \
  curl -fsSL https://raw.githubusercontent.com/TimoFreiberg/polytome/main/scripts/install-macos.sh | bash
```

Once installed, Polytome checks for and applies updates in-app (verified with both Tauri minisign and FIPS 204 ML-DSA-65 signatures).

## Development & Releasing

- Product decisions: [docs/ux.md](docs/ux.md)
- Local desktop workflow: [docs/desktop-workflow.md](docs/desktop-workflow.md)
- Cutting macOS releases: [docs/releasing.md](docs/releasing.md)
