"""Generate a compact pose table from the same assets and timing used in the browser."""
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import sys

def generate(root, output):
    from asset_paths import talos, require_assets
    require_assets()
    manifest = json.loads((talos / "manifest.json").read_text(encoding="utf-8"))
    timing = json.loads((root / "packages/animation/src/timing.json").read_text(encoding="utf-8"))
    assert manifest["width"] == manifest["height"] == 240
    assert manifest["rgb565"]["byteOrder"] == "LE"
    assert manifest["rgb565"]["bytesPerFrame"] == 115200
    assert set(timing["poses"]) == set(manifest["states"])
    eyes, mouths = manifest["eyes"], manifest["mouths"]
    rows = []
    for name, pose in manifest["states"].items():
        period, amplitude = timing["poses"][name]
        paths = []
        for eye in eyes:
            for mouth in mouths:
                frame = next(f for f in pose["frames"] if (f["eyes"], f["mouth"]) == (eye, mouth))
                path = frame["rgb565"]
                assert (talos / path).stat().st_size == 115200
                paths.append('"/' + path + '"')
        rows.append('  {"%s", %d, %d, %d, %s, {%s}},' % (
            name, eyes.index(pose["defaultEyes"]), mouths.index(pose["defaultMouth"]),
            period, amplitude, ", ".join(paths)))
    constants = [f"constexpr float {name} = {value};" for name, value in timing.items() if name != "poses"]
    polling = json.loads((root / "services/talos/src/polling.json").read_text(encoding="utf-8"))
    constants.extend(f"constexpr unsigned {name} = {value};" for name, value in polling.items())
    media = json.loads((root / "services/talos/src/media.json").read_text(encoding="utf-8"))
    constants.extend(f"constexpr unsigned {name} = {value};" for name, value in media.items())
    source = "\n".join(["#pragma once", "namespace talos {", *constants,
        "struct Pose { const char* name; int eyes, mouth, period; float amplitude; const char* frames[9]; };",
        "constexpr Pose poses[] = {", *rows, "};", "}"]) + "\n"
    output.mkdir(parents=True, exist_ok=True)
    profile = json.loads((root / "packages/contracts/src/persona.json").read_text(encoding="utf-8"))
    built = os.getenv("TALOS_BUILT_AT") or datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    info = {"personaVersion": profile["version"], "sourceCommit": profile["sourceCommit"], "builtAt": built}
    (output / "build-info.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
    lines = ["#pragma once", "namespace talos {"]
    for key, value in info.items():
        lines.append("constexpr char %s[] = %s;" % (key, json.dumps(value)))
    lines.extend(["}", ""])
    (output / "persona.h").write_text("\n".join(lines), encoding="ascii")
    header = output / "poses.h"
    if not header.exists() or header.read_text(encoding="utf-8") != source:
        header.write_text(source, encoding="utf-8")


if __name__ == "__main__":
    generate(Path(__file__).resolve().parents[2], Path(sys.argv[1]))
else:
    Import("env")
    path = Path(env.subst("$BUILD_DIR")) / "generated"
    project = Path(env.subst("$PROJECT_DIR")).resolve()
    sys.path.insert(0, str(project))
    generate(project.parents[1], path)
    env.Append(CPPPATH=[str(path)])
    if env.subst("$PIOENV") == "v12":
        import subprocess
        subprocess.run([sys.executable, str(Path(env.subst("$PROJECT_DIR")) / "assets.py"), str(path)], check=True)
