"""Prepare a separate local Muse SDK tree for Talos. Never alter the upstream checkout."""
import shutil
import subprocess
from pathlib import Path
from hooks import patch
import sys

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
WORK = ROOT / ".build/muse"
SDK = WORK / "gadget"
PROJECT = WORK / "project"
REVISION = "7bb729eb03855b67220326cb95ce0aaa763bf591"


def replace(path, before, after):
    source = path.read_text()
    if source.count(before) != 1:
        raise ValueError(f"SDK anchor changed in {path.name}")
    path.write_text(source.replace(before, after))


def prepare():
    actual = subprocess.check_output(["git", "-C", SDK, "rev-parse", "HEAD"], text=True).strip()
    if actual != REVISION or subprocess.check_output(["git", "-C", SDK, "status", "--porcelain"]):
        raise ValueError("A clean checkout of the pinned Muse Gadget SDK is required")
    if not PROJECT.exists():
        shutil.copytree(SDK, PROJECT, ignore=shutil.ignore_patterns(".git", "build", "sdkconfig", "managed_components"))
    esp = PROJECT / "esp32"
    muse = esp / "components/muse"
    for name in ["Kconfig", "CMakeLists.txt", "idf_component.yml"]:
        shutil.copyfile(SDK / "esp32/components/muse" / name, muse / name)
    replace(muse / "Kconfig", "        config MUSE_BOARD_WAVESHARE_S3_LCD19",
            '        config MUSE_BOARD_TALOS_V12\n            bool "LILYGO T-Camera Plus S3 V1.2"\n'
            '            depends on IDF_TARGET_ESP32S3\n        config MUSE_BOARD_WAVESHARE_S3_LCD19')
    replace(muse / "Kconfig", '        default "waveshare_s3_lcd19" if MUSE_BOARD_WAVESHARE_S3_LCD19',
            '        default "talos_v12" if MUSE_BOARD_TALOS_V12\n'
            '        default "waveshare_s3_lcd19" if MUSE_BOARD_WAVESHARE_S3_LCD19')
    replace(muse / "CMakeLists.txt", "    elseif(CONFIG_MUSE_BOARD_WAVESHARE_S3_LCD19)",
            '    elseif(CONFIG_MUSE_BOARD_TALOS_V12)\n        list(APPEND srcs "boards/board_talos.cpp" "gadget.cpp" "face.cpp")\n'
            '    elseif(CONFIG_MUSE_BOARD_WAVESHARE_S3_LCD19)')
    manifest = muse / "idf_component.yml"
    manifest.write_text(manifest.read_text().replace("waveshare_s3_lcd19", "talos_v12" + r'\", \"waveshare_s3_lcd19') +
                        "  espressif/esp32-camera: \"2.1.6\"\n")
    shutil.copyfile(HERE / "devices/sdkconfig.talos-v12", esp / "devices/sdkconfig.talos-v12")
    shutil.copyfile(HERE / "board_talos.cpp", muse / "boards/board_talos.cpp")
    shutil.copyfile(ROOT / "firmware/talos/include/board.h", muse / "boards/board.h")
    shutil.copyfile(HERE / "talos_gadget.h", muse / "talos_gadget.h")
    for name in ["gadget.cpp", "face.cpp", "policy.h"]:
        shutil.copyfile(HERE / name, muse / name)
    for name in ["board.h", "motion.h"]:
        shutil.copyfile(ROOT / "firmware/talos/include" / name, muse / name)
    subprocess.run([sys.executable, ROOT / "firmware/talos/generate.py", muse], check=True)
    patch(esp, SDK / "esp32", replace)


if __name__ == "__main__":
    prepare()
