"""Download the three approved offline clips, or make local PCM fixtures for hardware testing."""
import argparse
import json
from pathlib import Path
import ssl
import struct
import math
import sys
from urllib.request import Request, build_opener, HTTPSHandler, HTTPRedirectHandler

CLIPS = ("startup", "error", "reconnect")
MAX_BYTES = 16000 * 2 * 60
PROFILE = json.loads((Path(__file__).resolve().parents[2] / "packages/contracts/src/persona.json").read_text(encoding="utf-8"))
VERSION = PROFILE["version"]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fixture(index):
    return b"".join(struct.pack("<h", int(6500 * math.sin(2 * math.pi * (220 + index * 80) * i / 16000)))
                    for i in range(8000))


def download(device, pem, name):
    origin = device["url"]
    if not origin.startswith("https://") or any(c in origin[8:] for c in "/@?#"):
        raise ValueError("Invalid URL")
    opener = build_opener(NoRedirect(), HTTPSHandler(context=ssl.create_default_context(cafile=str(pem))))
    request = Request(origin + "/api/v1/talos/audio/" + name, headers={
        "Authorization": "Bearer " + device["token"], "X-Talos-Prepare": "1", "X-Talos-Persona": VERSION})
    with opener.open(request, timeout=20) as result:
        if result.headers.get("X-Talos-Persona") != VERSION:
            raise ValueError("Voice persona mismatch")
        if result.headers.get_content_type() != "audio/pcm":
            raise ValueError("Invalid content type")
        data = result.read(MAX_BYTES + 1)
    if not data or len(data) > MAX_BYTES or len(data) % 2:
        raise ValueError("Invalid audio")
    return data


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path, help="SD root or local staging directory")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--mock", action="store_true")
    mode.add_argument("--generate", action="store_true", help="Request the three clips, potentially consuming credits")
    parser.add_argument("--device", type=Path)
    parser.add_argument("--ca", type=Path)
    args = parser.parse_args()
    if args.generate and not (args.device and args.ca):
        parser.error("--generate requires --device and --ca")
    folder = args.output / "voice" / VERSION
    folder.mkdir(parents=True, exist_ok=True)
    device = json.loads(args.device.read_text(encoding="utf-8")) if args.generate else None
    if args.generate:
        print("Maximum characters for new clips:", sum(len(PROFILE["lines"][name]) for name in CLIPS))
    for index, name in enumerate(CLIPS):
        path = folder / (name + ".pcm")
        if path.exists():
            print(name + " already present, skipped")
            continue
        data = fixture(index) if args.mock else download(device, args.ca, name)
        with path.open("xb") as file:
            file.write(data)
        print(name + " ready")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError):
        sys.exit("Voice preparation failed. Check the device, certificate, speech settings and quota.")
