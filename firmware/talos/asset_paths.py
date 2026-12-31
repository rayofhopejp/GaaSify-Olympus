"""Resolve the shared Talos assets before any download or build."""
from pathlib import Path

root = Path(__file__).resolve().parents[2]
talos = root / "assets/gaasify-assets/talos"
def require_assets():
    if not (talos / "manifest.json").is_file():
        raise SystemExit("GaaSify-assets: git submodule update --init --recursive")
