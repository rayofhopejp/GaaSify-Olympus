"""Send one public reply to the Gadget endpoint for playback on a connected simulator."""
import http.client
import json
import re
import sys
import uuid
from pathlib import Path


def send(config, text):
    origin = re.fullmatch(r"https://([a-z0-9.-]+)", config["url"])
    if not origin or not re.fullmatch(r"[a-f0-9]{16}\.[a-f0-9]{64}", config["token"]):
        raise ValueError
    if not text.strip() or len(text) > 80 or len(text.encode()) > 255:
        raise ValueError
    body = json.dumps({"requestId": str(uuid.uuid4()), "text": text, "priority": "monologue",
                       "pose": "normal", "expiresInSeconds": 60}, ensure_ascii=False).encode()
    connection = http.client.HTTPSConnection(origin[1], timeout=15)
    try:
        connection.request("POST", "/api/v1/talos/gadget/speak", body, {
            "Content-Type": "application/json", "Authorization": "Bearer " + config["token"],
        })
        response = connection.getresponse()
        if response.status != 200:
            sys.exit(f"HTTP {response.status}")
        return json.loads(response.read())["status"]
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        file = Path("config/talos-gadget-test.local.json")
        if file.stat().st_mode & 0o077:
            raise ValueError
        config = json.loads(file.read_text(encoding="utf-8"))
        reply = input("家族に公開できる返答を1行で入力（接続中の全端末で再生）> ")
        print("受付状態", send(config, reply))
    except (OSError, ValueError, KeyError, EOFError, http.client.HTTPException):
        sys.exit("設定・台詞・接続を確認してください。通信失敗時は再送前にTheiaの発話履歴を確認してください。")
