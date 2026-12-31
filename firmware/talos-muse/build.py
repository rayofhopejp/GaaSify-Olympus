"""Build and verify a token-free Talos Gadget image with an activated ESP-IDF."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from prepare import HERE, PROJECT, REVISION, SDK, WORK, prepare


def run(*args, cwd=None):
    subprocess.run(args, cwd=cwd, check=True)


def build():
    sdk = Path(os.environ["IDF_PATH"]).resolve()
    version = (sdk / "tools/cmake/version.cmake").read_text()
    if re.findall(r"set\(IDF_VERSION_(?:MAJOR|MINOR|PATCH) (\d+)\)", version) != ["6", "0", "1"]:
        raise SystemExit("Activate ESP-IDF v6.0.1")
    if not SDK.exists():
        WORK.mkdir(parents=True, exist_ok=True)
        run("git", "clone", "--no-checkout", "--filter=blob:none", "https://github.com/meta/muse-gadget-sdk.git", SDK)
        run("git", "-C", SDK, "checkout", "--detach", REVISION)
    prepare()
    esp = PROJECT / "esp32"
    lock = HERE / "dependencies.lock"
    shutil.copyfile(lock, esp / lock.name)
    run("idf.py", "-B", "build", "-D", "IDF_TARGET=esp32s3", "-D",
        "SDKCONFIG_DEFAULTS=sdkconfig.defaults;devices/sdkconfig.muse;devices/sdkconfig.talos-v12", "build", cwd=esp)
    if lock.read_bytes() != (esp / lock.name).read_bytes():
        raise SystemExit("Component lock changed. Review dependencies before flash.")
    verify()


def verify():
    esp = PROJECT / "esp32"
    output = esp / "build"
    config = set((output / "sdkconfig").read_text().splitlines())
    required = {"CONFIG_MUSE_BOARD_TALOS_V12=y", "CONFIG_MUSE_HATCH=y", "CONFIG_SPIRAM_MODE_OCT=y",
                'CONFIG_GADGET_SDK_TOKEN=""', 'CONFIG_HOMEHUB_WIFI_PASSWORD=""', 'CONFIG_HOMEHUB_WIFI_SSID=""',
                "CONFIG_LOG_MAXIMUM_LEVEL=0", "# CONFIG_HOMEHUB_TUNNEL is not set",
                "# CONFIG_MUSE_REALTIME_VOICE is not set", "# CONFIG_HOMEHUB_OTA_ENABLED is not set"}
    irreversible = {"CONFIG_NVS_ENCRYPTION=y", "CONFIG_HOMEHUB_NVS_ENCRYPTION=y",
                    "CONFIG_SECURE_BOOT=y", "CONFIG_SECURE_FLASH_ENC_ENABLED=y"}
    if not required.issubset(config) or irreversible.intersection(config):
        raise SystemExit("Check board settings and remove local credentials from the build")
    run("c++", "-std=c++17", "-Wall", "-Wextra", "-Werror", "-I", esp / "components/muse",
        HERE / "test.cpp", "-o", WORK / "test-policy")
    run(WORK / "test-policy")
    files = json.loads((output / "flasher_args.json").read_text())["flash_files"]
    release = WORK / "release"
    release.mkdir(exist_ok=True)
    sha = []
    for address, name in files.items():
        source = output / name
        binary = source.read_bytes()
        if re.search(rb"mgst_[A-Za-z0-9_-]{43}|[a-f0-9]{16}\.[a-f0-9]{64}", binary):
            raise SystemExit("Credential pattern in image")
        if name == "muse-gadget.bin" and len(binary) > 4 * 1024 * 1024:
            raise SystemExit("Image exceeds the application slot")
        shutil.copyfile(source, release / source.name)
        sha.append(f"{hashlib.sha256(binary).hexdigest()}  {source.name}")
        print(address, source.name, len(binary))
    (release / "SHA256SUMS").write_text("\n".join(sha) + "\n")
    (release / "flash.json").write_text(json.dumps({a: Path(f).name for a, f in files.items()}, indent=2) + "\n")
    shutil.copyfile(SDK / "LICENSE", release / "SDK-LICENSE.txt")
    print("Verified", release)


if __name__ == "__main__":
    if sys.argv[1:] == ["--verify"]:
        verify()
    else:
        build()
