"""Provision over the board's USB CDC port. No firmware rebuild or secret echo."""
import argparse
import getpass
import json
from pathlib import Path
import sys
import time
import serial


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("port")
    parser.add_argument("device", type=Path, nargs="?")
    parser.add_argument("ca", type=Path, nargs="?")
    parser.add_argument("--clear", action="store_true", help="Hold KEY1 while sending the reset command")
    parser.add_argument("--pair-only", action="store_true", help="Keep the Wi-Fi list configured on the phone")
    args = parser.parse_args()
    if args.clear:
        message = b"CLEAR"
    else:
        if not args.device or not args.ca:
            parser.error("Provide the device file and CA certificate")
        device = json.loads(args.device.read_text(encoding="utf-8"))
        config = {"url": device["url"], "token": device["token"], "ca": args.ca.read_text(encoding="ascii")}
        if not args.pair_only:
            config["networks"] = []
            for index in range(4):
                ssid = input(f"Wi-Fi {index+1} SSID (empty to finish): ")
                if not ssid:
                    break
                password = getpass.getpass("Wi-Fi password: ")
                if not 1 <= len(ssid.encode()) <= 32 or not 8 <= len(password.encode()) <= 63:
                    sys.exit("Invalid Wi-Fi length.")
                if any(item["ssid"] == ssid for item in config["networks"]):
                    sys.exit("Duplicate Wi-Fi.")
                config["networks"].append({"ssid": ssid, "password": password})
            if not config["networks"]:
                sys.exit("Use --pair-only to keep Wi-Fi settings.")
        message = json.dumps(config, ensure_ascii=False).encode("utf-8")
        if len(message) > 6144:
            sys.exit("Configuration too large.")
    with serial.Serial(args.port, 115200, timeout=1, write_timeout=5) as port:
        time.sleep(2)
        port.reset_input_buffer()
        port.write(message + b"\n")
        for _ in range(20):
            result = port.readline().strip()
            if result in (b"SAVED", b"CLEARED"):
                print("Device configuration updated.")
                return
            if result == b"INVALID":
                break
    sys.exit("Configuration was not confirmed. Check the port and inputs.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, serial.SerialException):
        sys.exit("Provisioning failed. Check the local file and USB port.")
