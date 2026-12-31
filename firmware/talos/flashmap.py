"""Export PlatformIO's actual Espressif upload layout without any local paths."""
from pathlib import Path
import json

Import("env")
build = Path(env.subst("$BUILD_DIR"))
images = [{"offset": int(str(offset), 0), "file": Path(env.subst(str(path))).name}
          for offset, path in env["FLASH_EXTRA_IMAGES"]]
images.append({"offset": int(env.subst("$ESP32_APP_OFFSET"), 0), "file": "firmware.bin"})
build.mkdir(parents=True, exist_ok=True)
(build / "flash-map.json").write_text(json.dumps(images, indent=2) + "\n", encoding="ascii")
