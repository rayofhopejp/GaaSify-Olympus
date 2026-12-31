"""Administrator-only device enrollment and revocation. Never print or pass a token to AWS."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys


def aws(*args):
    result = subprocess.run(["aws", *args, "--output", "json", "--no-cli-pager"],
                            capture_output=True, check=True)
    return json.loads(result.stdout or "{}")


def device_label(token):
    return hashlib.sha256(('DEVICE#' + token[:16]).encode()).hexdigest()[:12]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["register", "revoke", "identify"])
    parser.add_argument("file", type=Path, help="private .local.json device file")
    parser.add_argument("--gadget", action="store_true", help="restrict this credential to Muse Gadget playback")
    args = parser.parse_args()
    if not args.file.name.endswith(".local.json"):
        parser.error("Use a .local.json filename")
    if args.action == "identify":
        config = json.loads(args.file.read_text(encoding="utf-8"))
        print("Theia: " + device_label(config["token"]))
        return
    stack = aws("cloudformation", "describe-stacks", "--stack-name", "Theia")["Stacks"][0]
    url = next(row["OutputValue"] for row in stack["Outputs"] if row["OutputKey"] == "TheiaUrl").rstrip("/")
    resources = aws("cloudformation", "list-stack-resources", "--stack-name", "Theia")["StackResourceSummaries"]
    table = next(row["PhysicalResourceId"] for row in resources if row["ResourceType"] == "AWS::DynamoDB::Table"
                 and row["LogicalResourceId"].startswith("Sessions"))
    if args.action == "register":
        token = secrets.token_hex(8) + "." + secrets.token_hex(32)
        with os.fdopen(os.open(args.file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
            json.dump({"url": url, "token": token}, file)
    else:
        config = json.loads(args.file.read_text(encoding="utf-8"))
        if config["url"] != url:
            raise ValueError("wrong stack")
        token = config["token"]
    key = {"pk": {"S": "talos"}, "sk": {"S": "DEVICE#" + token[:16]}}
    digest = hashlib.sha256(token.encode()).hexdigest()
    if args.action == "register":
        item = {**key, "revision": {"N": "1"}, "value": {"M": {"digest": {"S": digest}, "active": {"BOOL": True}}}}
        if args.gadget:
            item["value"]["M"]["gadget"] = {"BOOL": True}
        aws("dynamodb", "put-item", "--table-name", table, "--item", json.dumps(item),
            "--condition-expression", "attribute_not_exists(pk)")
    else:
        aws("dynamodb", "delete-item", "--table-name", table, "--key", json.dumps(key),
            "--condition-expression", "#v.digest = :digest", "--expression-attribute-names", '{"#v":"value"}',
            "--expression-attribute-values", json.dumps({":digest": {"S": digest}}))
    print("Device registered. Theia: " + device_label(token) if args.action == "register" else "Device revoked.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, StopIteration, subprocess.CalledProcessError):
        sys.exit("Device operation failed. Check AWS profile, region, permissions and local file.")
