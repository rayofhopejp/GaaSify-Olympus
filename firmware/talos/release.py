"""Package both PlatformIO builds and the manifest's SD assets without credentials."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import shutil
import struct
from zipfile import ZipFile, ZIP_DEFLATED

from asset_paths import talos, require_assets
from assets import rgb565
from PIL import Image, ImageColor

project = Path(__file__).resolve().parent
root = project.parents[1]
output = root / ".build/talos-release"
packages = Path(os.getenv("PLATFORMIO_CORE_DIR", Path.home() / ".platformio")) / "packages"
esptool = [sys.executable, packages / "tool-esptoolpy/esptool.py", "--chip", "esp32s3"]


def sd_frame(png, background):
    # The distributed frames truncate, rather than round, each alpha blend.
    def blend(pixel):
        alpha = pixel[3]
        return tuple((value * alpha + bg * (255 - alpha)) // 255
                     for value, bg in zip(pixel[:3], background))

    blended = Image.new("RGB", png.size)
    blended.putdata([blend(pixel) for pixel in png.convert("RGBA").getdata()])
    return rgb565(blended)


def bundle_sd():
    require_assets()
    manifest = json.loads((talos / "manifest.json").read_text(encoding="utf-8"))
    paths = {}
    for state in manifest["states"].values():
        paths[state["baseRgb565"]] = state["basePng"]
        for frame in state["frames"]:
            paths[frame["rgb565"]] = frame["png"]
    if len(paths) != 100:
        raise ValueError("Expected 10 poses and 90 animation frames")
    archive = output / "talos-sd.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED) as sd:
        background = ImageColor.getrgb(manifest["background"])
        for name, source in paths.items():
            with Image.open(talos / source) as png:
                if png.size != (240, 240) or not name.startswith("rgb565/"):
                    raise ValueError(name)
                sd.writestr(name, sd_frame(png, background))
    with ZipFile(archive) as sd:
        if sd.testzip() or any(sd.read(name) != (talos / name).read_bytes() for name in paths):
            raise ValueError("SD archive verification failed")
    return archive


def bundle_flash(env):
    build = project / ".pio/build" / env
    layout = json.loads((build / "flash-map.json").read_text(encoding="ascii"))
    parts = []
    for row in layout:
        name = row["file"]
        if name not in {"bootloader.bin", "partitions.bin", "boot_app0.bin", "firmware.bin"}:
            raise ValueError("Unexpected flash part")
        src = build / name if name != "boot_app0.bin" else packages / "framework-arduinoespressif32/tools/partitions" / name
        target = output / (env + "-" + name)
        shutil.copyfile(src, target)
        parts.append((row["offset"], target))
    offsets = {path.name[len(env)+1:]: off for off, path in parts}
    table = (output / (env + "-partitions.bin")).read_bytes()
    partitions = {}
    for pos in range(0, len(table), 32):
        magic, kind, subtype, offset, size, name, flags = struct.unpack_from("<HBBII16sI", table, pos)
        if magic != 0x50aa:
            break
        partitions[name.split(b"\0")[0].decode("ascii")] = (offset, size)
    if offsets["firmware.bin"] != partitions["app0"][0] or offsets["boot_app0.bin"] != partitions["otadata"][0]:
        raise ValueError("Partition table and upload map disagree")
    if (output / (env + "-firmware.bin")).stat().st_size > partitions["app0"][1]:
        raise ValueError("Firmware does not fit")
    info = build / "generated/build-info.json"
    metadata = json.loads(info.read_text(encoding="utf-8"))
    binary = (output / (env + "-firmware.bin")).read_bytes()
    if not all(metadata[k].encode("ascii") in binary for k in ("personaVersion", "builtAt")):
        raise ValueError("Missing persona or build timestamp")
    info_file = output / (env + "-build-info.json")
    shutil.copyfile(info, info_file)
    for off, path in parts:
        if path.name.endswith(("bootloader.bin", "firmware.bin")):
            subprocess.run([*esptool, "image_info", path], check=True)
    target = output / f"talos-{env}.bin"
    cmd = [*esptool, "merge_bin", "-o", target]
    for offset, path in parts:
        cmd.extend([hex(offset), path])
    subprocess.run(cmd, check=True)
    image = target.read_bytes()
    for offset, path in parts:
        data = path.read_bytes()
        if image[offset:offset + len(data)] != data:
            raise ValueError(f"Flash verification failed at {offset:#x}")
    config = output / f"{env}-flash-map.json"
    config.write_text(json.dumps([{"offset": off, "file": path.name} for off, path in parts], indent=2) + "\n", encoding="ascii")
    return [target, config, info_file, *(p for _, p in parts)]


if __name__ == "__main__":
    output.mkdir(parents=True, exist_ok=True)
    license_file = output / "BIZUDGothic-OFL.txt"
    shutil.copyfile(root / ".build/talos-font/OFL.txt", license_file)
    artifacts = [bundle_sd(), license_file, *bundle_flash("v12"), *bundle_flash("v10_v11")]
    sums = [f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in artifacts]
    (output / "SHA256SUMS").write_text("".join(sums), encoding="ascii")
    print("Verified SD archive, flash maps and both firmware images.")
