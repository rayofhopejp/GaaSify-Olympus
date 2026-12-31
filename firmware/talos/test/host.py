from pathlib import Path
import os
import subprocess
import sys
import tempfile

project = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as output:
    executable = Path(output) / ("host.exe" if os.name == "nt" else "host")
    subprocess.run([sys.executable, project / "generate.py", output], check=True)
    subprocess.run([os.environ.get("CXX", "g++"), "-std=c++11", "-Wall", "-Werror",
                    "-I", output, "-I", project / "include", project / "test/host.cpp",
                    "-o", executable], check=True)
    subprocess.run([executable], check=True)
print("Talos host tests passed")
