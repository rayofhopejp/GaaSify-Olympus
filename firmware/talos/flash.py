"""Check local artifacts, then optionally flash a V1.2 over USB. No eFuse commands."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

project = Path(__file__).resolve().parent
release = project.parents[1] / ".build/talos-release"


def verify():
    sums = (release / "SHA256SUMS").read_text(encoding="ascii").splitlines()
    verified = set()
    for line in sums:
        digest, name = line.split("  ")
        if Path(name).name != name or hashlib.sha256((release / name).read_bytes()).hexdigest() != digest:
            raise ValueError("Invalid package or checksum")
        verified.add(name)
    layout = json.loads((release / "v12-flash-map.json").read_text(encoding="ascii"))
    if not {"v12-flash-map.json", "talos-v12.bin", *(part["file"] for part in layout)} <= verified:
        raise ValueError("Incomplete package")
    if not all(part["file"].startswith("v12-") for part in layout):
        raise ValueError("Wrong board")
    return layout


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("port", help="COM5 or /dev/ttyACM0")
    parser.add_argument("--write", action="store_true", help="Actually write the flash")
    parser.add_argument("--initial", action="store_true", help="First install or recovery. Replaces NVS.")
    parser.add_argument("--baud", default=460800, type=int, choices=[115200, 460800, 921600])
    args = parser.parse_args()
    layout = verify()
    if not args.initial:
        layout = [p for p in layout if p["file"] == "v12-firmware.bin"]
    for part in layout:
        print(hex(part["offset"]), part["file"])
    if not args.write:
        print("Verified. Dry run only.")
        return
    local = project.parents[1] / ".build/talos-tooling"
    core = Path(os.getenv("PLATFORMIO_CORE_DIR", local if local.is_dir() else Path.home() / ".platformio"))
    tool = core / "packages/tool-esptoolpy/esptool.py"
    if tool.exists():
        cmd = [sys.executable, tool]
    else:
        from importlib.metadata import version
        if version("esptool") != "4.5.1":
            raise ValueError("Use esptool 4.5.1")
        cmd = [sys.executable, "-m", "esptool"]
    cmd += ["--chip", "esp32s3", "--port", args.port, "--baud", str(args.baud),
           "write_flash", "--flash_size", "16MB"]
    for part in layout:
        cmd.extend([hex(part["offset"]), release / part["file"]])
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
