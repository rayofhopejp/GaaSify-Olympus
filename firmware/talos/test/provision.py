"""Exercise provisioning against a fake USB CDC endpoint. No serial access."""
from pathlib import Path
from unittest.mock import patch
import json
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import provision


class Serial:
    frames = []

    def __init__(self, *_args, **_kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def reset_input_buffer(self):
        pass

    def write(self, frame):
        self.frames.append(frame)

    def readline(self):
        return b"SAVED\n"


with tempfile.TemporaryDirectory() as folder:
    file = Path(folder) / "mock.json"
    cert = Path(folder) / "mock.pem"
    file.write_text(json.dumps({"token": "mock", "url": "https://example.invalid"}))
    cert.write_text("mock cert")
    args = ["provision.py", "TEST", str(file), str(cert)]
    with patch.object(provision.serial, "Serial", Serial), patch.object(provision.time, "sleep"), \
         patch("builtins.input", side_effect=["One", "Two", ""]), \
         patch.object(provision.getpass, "getpass", side_effect=["mock-pass1", "mock-pass2"]):
        with patch.object(sys, "argv", args):
            provision.main()
        assert [item["ssid"] for item in json.loads(Serial.frames[-1])["networks"]] == ["One", "Two"]
        with patch.object(sys, "argv", args + ["--pair-only"]):
            provision.main()
        assert "networks" not in json.loads(Serial.frames[-1])
        with patch.object(sys, "argv", ["provision.py", "TEST", "--clear"]):
            provision.main()
        assert Serial.frames[-1] == b"CLEAR\n"
print("Talos mock USB tests passed")
