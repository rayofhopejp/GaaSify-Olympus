"""Create flash-resident fallback poses and a small 16x16 Japanese bitmap font."""
import hashlib
import json
import sys
from pathlib import Path
from asset_paths import talos, require_assets
from urllib.request import urlopen
from PIL import Image, ImageFont
from fontTools.ttLib import TTFont

root = Path(__file__).resolve().parents[2]
font_dir = root / ".build/talos-font"
source = "https://raw.githubusercontent.com/google/fonts/01ac47e0b1cddbc298334c69a5dfafb0205ffa28/ofl/bizudgothic/"
files = {"BIZUDGothic-Regular.ttf": "709fcd41e3209fb765da750472f55ccdf925653e9fa7e1eb007cb65c8f749c75",
         "OFL.txt": "e753d7155d53c747d037a445e584c8ecfca6dd79846db610417e282a736b28bc"}


def get_font():
    font_dir.mkdir(parents=True, exist_ok=True)
    for name, digest in files.items():
        path = font_dir / name
        data = path.read_bytes() if path.exists() else urlopen(source + name, timeout=30).read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("Font integrity error")
        if not path.exists():
            path.write_bytes(data)
    return font_dir / "BIZUDGothic-Regular.ttf"


def rgb565(image):
    pixels = image.convert("RGB").getdata()
    return b"".join(((r >> 3) << 11 | (g >> 2) << 5 | b >> 3).to_bytes(2, "little")
                    for r, g, b in pixels)


def glyphs(path):
    font = ImageFont.truetype(str(path), 16)
    with TTFont(path) as face:
        codes = sorted(c for c in face.getBestCmap() if 0x20 <= c <= 0x7e or 0x3000 <= c <= 0x30ff
                       or 0x4e00 <= c <= 0x9fff or 0xff01 <= c <= 0xffef)
    data = bytearray()
    for code in codes:
        mask = font.getmask(chr(code), mode="1")
        w, h = mask.size
        glyph = Image.new("1", (16, 16))
        if w and h:
            tile = Image.frombytes("L", (w, h), bytes(mask)).convert("1")
            glyph.paste(tile, ((16-w)//2, (16-h)//2))
        data.extend(code.to_bytes(2, "little"))
        data.extend(glyph.tobytes())
    return data


def generate(out):
    out.mkdir(parents=True, exist_ok=True)
    require_assets()
    manifest = json.loads((talos / "manifest.json").read_text(encoding="utf-8"))
    paths = [talos / pose["basePng"] for pose in manifest["states"].values()]
    font = get_font()
    header = out / "assets.h"
    if header.exists() and header.stat().st_mtime >= max(p.stat().st_mtime for p in [*paths, font, Path(__file__)]):
        return
    images = bytearray()
    for path in paths:
        with Image.open(path) as png:
            if png.size != (240, 240):
                raise ValueError("Unexpected pose dimensions")
            canvas = Image.new("RGBA", png.size, manifest["background"])
            canvas.alpha_composite(png.convert("RGBA"))
            images.extend(rgb565(canvas))
    with header.open("w", encoding="ascii") as stream:
        stream.write("#pragma once\n#include <stdint.h>\nnamespace talos {\n")
        for name, data in (("fallback", images), ("fontData", glyphs(font))):
            stream.write(f"alignas(4) static const uint8_t {name}[] = {{\n")
            for i in range(0, len(data), 64):
                stream.write(",".join(map(str, data[i:i+64])) + ",\n")
            stream.write("};\n")
        stream.write("}\n")


if __name__ == "__main__":
    generate(Path(sys.argv[1]))
