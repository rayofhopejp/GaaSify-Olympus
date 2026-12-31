"""Provision an owner or a read-only family account after approval (Linux/WSL)."""
import argparse
import getpass
import json
import os
from pathlib import Path
import re
import string
import subprocess
import sys
import warnings


def password_issues(password):
    issues = []
    if not 16 <= len(password) <= 256:
        issues.append("16〜256文字")
    for chars, label in [(string.ascii_uppercase, "半角英大文字"), (string.ascii_lowercase, "半角英小文字"),
                         (string.digits, "半角数字"), (string.punctuation, "半角記号（! や # など）")]:
        if not any(ch in chars for ch in password):
            issues.append(label)
    if any(ch.isspace() for ch in password):
        issues.append("空白を除く")
    return issues


def read_password():
    if not sys.stdin.isatty():
        raise SystemExit("WSLの対話型ターミナルで直接実行してください。")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            password = getpass.getpass("Theiaのパスワード（16文字以上）: ")
            issues = password_issues(password)
            if issues:
                raise SystemExit("次の条件を確認してください。 " + "、".join(issues))
            if password != getpass.getpass("確認: "):
                raise SystemExit("確認入力が一致しません。")
            return password
        except (EOFError, getpass.GetPassWarning):
            raise SystemExit("非表示で入力できません。WSLの対話型ターミナルで直接実行してください。")


def aws(*args, payload=None):
    command = ["aws", *args, "--profile", "default", "--region", config["region"], "--output", "json", "--no-cli-pager"]
    options = {"stdout": subprocess.PIPE, "stderr": subprocess.PIPE}
    if payload is not None:
        fd = os.memfd_create("theia-input")
        with os.fdopen(fd, "w+") as handle:
            json.dump(payload, handle)
            handle.flush()
            handle.seek(0)
            result = subprocess.run(command + ["--cli-input-json", f"file:///proc/self/fd/{fd}"],
                                    pass_fds=[fd], **options)
    else:
        result = subprocess.run(command, **options)
    if result.returncode:
        code = re.search(rb"\((InvalidPasswordException|PasswordHistoryPolicyViolationException|AccessDeniedException|NotAuthorizedException|ExpiredToken|TooManyRequestsException|InvalidParameterException)\)", result.stderr)
        reason = code[1].decode() if code else "AWS CLIエラー " + str(result.returncode)
        if reason == "InvalidPasswordException":
            reason += "。半角英大文字・小文字・数字・記号を含め、空白を避けてください。"
        raise SystemExit(f"{args[1]} に失敗しました。{reason}")
    return json.loads(result.stdout or b"{}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--family", action="store_true", help="Set the family read-only password")
    name = "family" if parser.parse_args().family else "theia"
    config = json.loads(Path("config/deployment.local.json").read_text())
    if aws("sts", "get-caller-identity")["Account"] != config["account"]:
        raise SystemExit("AWSアカウントが一致しません。")
    outputs = aws("cloudformation", "describe-stacks", "--stack-name", "Theia")["Stacks"][0]["Outputs"]
    pool = next(row["OutputValue"] for row in outputs if row["OutputKey"] == "UserPoolId")
    password = read_password()
    user = {"UserPoolId": pool, "Username": name}
    accounts = aws("cognito-idp", "list-users", "--user-pool-id", pool)["Users"]
    if any(entry["Username"] not in ("theia", "family") for entry in accounts):
        raise SystemExit("想定外のユーザーが存在します。")
    if not any(entry["Username"] == name for entry in accounts):
        aws("cognito-idp", "admin-create-user", payload={**user, "MessageAction": "SUPPRESS"})
    aws("cognito-idp", "admin-set-user-password", payload={**user, "Permanent": True, "Password": password})
    if aws("cognito-idp", "admin-get-user", "--user-pool-id", pool, "--username", name)["UserStatus"] != "CONFIRMED":
        raise SystemExit("アカウントの状態を確認してください。")
    print("Theiaのアカウントを設定しました。")
