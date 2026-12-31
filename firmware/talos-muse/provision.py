"""Local USB provisioning. Values go to the device only, never to argv or stdout."""
import argparse
import getpass
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path

import serial

LOCAL_CHAT = Path(__file__).resolve().parents[2] / "config/talos-muse.local.json"


def chat_session(explicit):
    if explicit:
        return explicit
    if LOCAL_CHAT.exists():
        return uuid.UUID(json.loads(LOCAL_CHAT.read_text(encoding="utf-8"))["sessionId"])
    raise ValueError("Provide an existing Muse side chat ID")


def send(port, name, line):
    with serial.Serial(port, 115200, timeout=0.25, write_timeout=3) as usb:
        usb.reset_input_buffer()
        usb.write((">" + name + "=" + line + "\n").encode("ascii"))
        usb.flush()
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if usb.readline().strip() == ("@" + name + " ok").encode("ascii"):
                return
    raise RuntimeError("Provisioning failed")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("port")
    parser.add_argument("device", type=Path, help="Gadget-only Talos .local.json")
    parser.add_argument("--session", type=uuid.UUID, help="existing Muse side chat session ID")
    parser.add_argument("--sdk-token", action="store_true", help="also provision the Muse SDK token")
    args = parser.parse_args()
    if not args.device.name.endswith(".local.json") or args.device.stat().st_mode & 0o077:
        raise ValueError("Use a private local device file")
    config = json.loads(args.device.read_text())
    session = chat_session(args.session)
    if not re.fullmatch(r"https://[a-z0-9.-]{3,119}", config["url"]) or not re.fullmatch(
            r"[a-f0-9]{16}\.[a-f0-9]{64}", config["token"]):
        raise ValueError("Invalid device configuration")
    if args.sdk_token:
        if not sys.stdin.isatty():
            raise ValueError("A private terminal is required")
        token = getpass.getpass("Muse SDK token: ")
        if not re.fullmatch(r"mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", token):
            raise ValueError("Invalid SDK token")
        send(args.port, "sdk_token", token)
        time.sleep(5)
    send(args.port, "talos", f"{config['url']} {config['token']} {session}")
    print("Talos configuration accepted with the selected side chat.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, serial.SerialException):
        sys.exit("Provisioning failed. Check the USB port and private configuration file.")
