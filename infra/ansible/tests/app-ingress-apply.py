"""Exercise the apply play's actual ownership/address guards locally, without host writes."""

import base64
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import yaml


ROOT = Path(__file__).resolve().parents[1]
SOURCE = yaml.safe_load((ROOT / "configure-app-ingress.yml").read_text())[0]
GUARDS = [task for task in SOURCE["tasks"] if "ansible.builtin.assert" in task]
BASE = {
    "nullsink_ingress_owner": {"stat": {"isreg": True, "islnk": False, "uid": 0, "gid": 0}},
    "nullsink_ingress_owner_content": {"content": base64.b64encode(b"ansible-v1\n").decode()},
    "nullsink_domain": "localhost",
    "nullsink_proxy_upstream": "127.0.0.1:8080",
    "nullsink_payments_upstream": "127.0.0.1:8081",
    "nullsink_wg_address": "10.77.0.1/32",
    "nullsink_ingress_address": {"stdout": json.dumps([{"addr_info": [
        {"family": "inet", "local": "10.77.0.1", "prefixlen": 32},
    ]}])},
}


def rejects(name, **changes):
    return {"name": name, "vars": BASE | changes, "block": deepcopy(GUARDS) + [{
        "ansible.builtin.fail": {"msg": "Unexpectedly accepted fixture"},
    }], "rescue": [{"ansible.builtin.assert": {"that": [
        "ansible_failed_task.action == 'ansible.builtin.assert'",
        "ansible_failed_result.evaluated_to is defined and not ansible_failed_result.evaluated_to",
    ]}}]}


tasks = [{"name": "Accept the reviewed existing host", "vars": BASE, "block": deepcopy(GUARDS)}]
tasks.append({"name": "Accept a public hostname", "vars": BASE | {"nullsink_domain": "origin.example.invalid"}, "block": deepcopy(GUARDS)})
for stat in ({}, {"isreg": False}, {"isreg": True, "islnk": True}, {"isreg": True, "islnk": False, "uid": 1000, "gid": 0}):
    tasks.append(rejects("Reject an absent or unsafe marker", nullsink_ingress_owner={"stat": stat}))
for value in (b"ansible-v1", b"ansible-v1\n\n", b"release\n"):
    tasks.append(rejects("Reject an inexact ownership declaration", nullsink_ingress_owner_content={"content": base64.b64encode(value).decode()}))
tasks.append(rejects("Reject injected Caddy syntax", nullsink_domain="localhost\n:8083"))
tasks.append(rejects("Reject a different application backend", nullsink_proxy_upstream="10.77.0.2:8080"))
for address in ("10.77.0.2/32", "10.77.0.1/24"):
    ip, prefix = address.split("/")
    tasks.append(rejects("Reject a mismatched live tunnel address", nullsink_ingress_address={"stdout": json.dumps([{"addr_info": [
        {"family": "inet", "local": ip, "prefixlen": int(prefix)},
    ]}])}))

with tempfile.TemporaryDirectory(prefix="nullsink-ingress-apply-test-") as directory:
    work = Path(directory)
    play = [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": tasks}]
    path = work / "test.yml"
    path.write_text(yaml.safe_dump(play, sort_keys=False))
    binary = shutil.which("ansible-playbook")
    if not binary:
        raise SystemExit("Activate the pinned Ansible environment first.")
    env = os.environ | {"ANSIBLE_HOME": str(work / "ansible"), "ANSIBLE_NOCOLOR": "1"}
    result = subprocess.run([binary, "-i", "localhost,", str(path)], env=env, text=True, capture_output=True)
    if result.returncode:
        raise SystemExit(result.stdout + result.stderr)
print(f"PASS: {len(tasks)} real ownership, site/backend and private-address guard cases.")
print("No host contacted; Linux firewall activation, systemd and live Caddy reconciliation still need staging qualification.")
