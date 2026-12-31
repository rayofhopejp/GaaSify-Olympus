"""Show the latest Gmail forwarding confirmation on the owner's terminal."""
import json
import os
import re
import subprocess
from email import policy
from email.parser import BytesParser
from pathlib import Path
from urllib.parse import urlsplit


def aws(*args):
    return subprocess.check_output(
        ["aws", *args, "--region", "ap-northeast-1", "--no-cli-pager"],
        stderr=subprocess.DEVNULL,
    )


def confirmation(mail):
    senders = getattr(mail["From"], "addresses", [])
    if len(senders) != 1 or senders[0].addr_spec.lower() not in {
        "gmail-noreply@google.com", "forwarding-noreply@google.com",
    }:
        return None
    subject = str(mail["Subject"])
    if not re.search(r"転送|forwarding", subject, re.I):
        return None
    body = mail.get_body(preferencelist=("plain", "html"))
    content = body.get_content() if body else ""
    code = re.search(r"(?:確認コード|confirmation code|verification code)[^0-9]{0,32}([0-9]{6,12})\b",
                     subject + "\n" + content, re.I)
    if code:
        return "確認コード", code.group(1)

    # The first Google link follows the approval instructions. The later link
    # cancels forwarding, so never search beyond the cancellation paragraph.
    approval = re.split(r"キャンセル|取り消|cancel|revoke|disable", content, maxsplit=1, flags=re.I)[0]
    for match in re.finditer(r'https://[^\s<>"\']+', approval):
        url = match.group()
        parsed = urlsplit(url)
        if parsed.netloc.lower() == "mail-settings.google.com":
            return "承認リンク", url
    return None


def main():
    outputs = json.loads(Path("config/deployment-outputs.local.json").read_text())
    bucket = outputs["GaaSifyBot"]["InboxBucket"]
    objects = json.loads(aws("s3api", "list-objects-v2", "--bucket", bucket,
                             "--prefix", "mail/", "--query", "Contents", "--output", "json")) or []
    for obj in sorted(objects, key=lambda item: item["LastModified"], reverse=True):
        raw = aws("s3", "cp", f"s3://{bucket}/{obj['Key']}", "-", "--only-show-errors")
        mail = BytesParser(policy=policy.default).parsebytes(raw)
        result = confirmation(mail)
        if result:
            label, value = result
            # Terminal output may be shared with a chat or captured in logs.
            path = Path("config/forwarding-confirmation.local.txt")
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w") as private:
                private.write(value + "\n")
            print(obj["LastModified"], label, "を保存しました。")
            print("別のターミナルで nano config/forwarding-confirmation.local.txt を開いてください。")
            return
    print("転送確認メールが見つかりません。受信を待ち、もう一度実行してください。")


if __name__ == "__main__":
    main()
