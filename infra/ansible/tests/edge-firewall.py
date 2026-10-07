"""Exercise the edge play's real guards locally, without firewall or host commands."""

from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import yaml


ROOT = Path(__file__).resolve().parents[1]
SOURCE = yaml.safe_load((ROOT / "configure-edge-firewall.yml").read_text())[0]
GUARDS = [task for task in SOURCE["tasks"] if "ansible.builtin.assert" in task]
UFW = next(task for task in SOURCE["tasks"] if task.get("register") == "nullsink_edge_ufw_status")
GUARDS.append({
    "name": "Evaluate the actual UFW failure condition without running UFW",
    "ansible.builtin.assert": {"that": f"not ({UFW['failed_when']})"},
    "when": UFW["when"],
})
PATHS = ["/opt/nullsink", "/etc/nullsink-host-config-owner", "/etc/systemd/system/caddy.service.d/nullsink.conf"]
BASE = {
    "nullsink_public_interface": "ens3",
    "nullsink_edge_app_paths": {"results": [{"item": path, "stat": {"exists": False}} for path in PATHS]},
    "nullsink_edge_public_link": {"stdout": json.dumps([{"flags": ["UP"]}])},
    "nullsink_wg_address": "10.77.0.2/32",
    "nullsink_edge_private_address": {"stdout": json.dumps([{"addr_info": [
        {"family": "inet", "local": "10.77.0.2", "prefixlen": 32},
    ]}])},
    "nullsink_edge_ufw": {"stat": {"exists": True}},
    "nullsink_edge_ufw_status": {"rc": 0, "stdout": "Status: inactive"},
}


def rejects(name, variables):
    return {"name": name, "vars": variables, "block": deepcopy(GUARDS) + [{
        "ansible.builtin.fail": {"msg": "Unexpectedly accepted fixture"},
    }], "rescue": [{"ansible.builtin.assert": {"that": [
        "ansible_failed_task.action == 'ansible.builtin.assert'",
        "item.evaluated_to is defined and not item.evaluated_to",
    ]}, "loop": "{{ ansible_failed_result.results | default([ansible_failed_result]) | selectattr('failed', 'defined') | selectattr('failed') | list }}"}]}


tasks = [{"name": "Accept the qualified edge", "vars": BASE, "block": deepcopy(GUARDS)}]
tasks.append({"name": "Accept an edge without UFW", "vars": BASE | {
    "nullsink_edge_ufw": {"stat": {"exists": False}},
    "nullsink_edge_ufw_status": {},
}, "block": deepcopy(GUARDS)})
tasks.append(rejects("Reject missing public interface", {key: value for key, value in BASE.items() if key != "nullsink_public_interface"}))
for interface in ("lo", "wg-edge", "ens3\"", "ens3\n", "a" * 16):
    tasks.append(rejects("Reject an unsafe public interface", BASE | {"nullsink_public_interface": interface}))
tasks.append(rejects("Reject a down public interface", BASE | {
    "nullsink_edge_public_link": {"stdout": json.dumps([{"flags": []}])},
}))
for path in PATHS:
    variables = deepcopy(BASE)
    next(item for item in variables["nullsink_edge_app_paths"]["results"] if item["item"] == path)["stat"]["exists"] = True
    tasks.append(rejects(f"Reject application host identified by {path}", variables))
for addresses in (
    [],
    [{"family": "inet", "local": "10.77.0.1", "prefixlen": 32}],
    [{"family": "inet", "local": "10.77.0.2", "prefixlen": 24}],
    [{"family": "inet6", "local": "::1", "prefixlen": 128}],
    [{"family": "inet", "local": "10.77.0.2", "prefixlen": 32}] * 2,
):
    tasks.append(rejects("Reject an unexpected tunnel address", BASE | {
        "nullsink_edge_private_address": {"stdout": json.dumps([{"addr_info": addresses}])},
    }))
for rc, stdout in ((0, "Status: active"), (1, "Status: inactive"), (0, "")):
    tasks.append(rejects("Reject an active or uninspectable UFW manager", BASE | {
        "nullsink_edge_ufw_status": {"rc": rc, "stdout": stdout},
    }))

with tempfile.TemporaryDirectory(prefix="nullsink-edge-firewall-test-") as directory:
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
print(f"PASS: {len(tasks)} real edge interface, application-host refusal, private-address and UFW guard cases.")
print("No hosts contacted; Linux firewall syntax, packet filtering, activation and reboot still require staging qualification.")
