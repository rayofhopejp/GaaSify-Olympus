"""Run from a Python environment with requirements.txt installed."""
import os
from datetime import datetime, timezone
import subprocess
import sys
from pathlib import Path

from asset_paths import require_assets

require_assets()
project = Path(__file__).resolve().parent
root = project.parents[1]
env = os.environ.copy()
env["TALOS_BUILT_AT"] = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
env.setdefault("PLATFORMIO_CORE_DIR", str(root / ".build/talos-tooling"))
env["PLATFORMIO_SETTING_ENABLE_TELEMETRY"] = "no"
for name in ("v12", "v10_v11"):
    subprocess.run([sys.executable, "-m", "platformio", "run", "-d", project, "-e", name], env=env, check=True)
for script in ("test/host.py", "test/provision.py", "release.py"):
    subprocess.run([sys.executable, project / script], env=env, check=True)
