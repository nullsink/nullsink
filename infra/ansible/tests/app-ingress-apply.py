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
GUARDS = [deepcopy(task) for task in SOURCE["tasks"]
          if "ansible.builtin.assert" in task or task.get("ansible.builtin.import_tasks") == "tasks/origin-inputs.yml"]
for task in GUARDS:
    if "ansible.builtin.import_tasks" in task:
        task["ansible.builtin.import_tasks"] = str(ROOT / task["ansible.builtin.import_tasks"])

BASE = {
    "nullsink_ingress_owner": {"stat": {"isreg": True, "islnk": False, "uid": 0, "gid": 0}},
    "nullsink_ingress_owner_content": {"content": base64.b64encode(b"ansible-v1\n").decode()},
    "nullsink_domain": "localhost",
    "nullsink_origin_mode": "transitional",
    "nullsink_caddy_source": (ROOT / "../../core/deploy/Caddyfile").read_text(),
    "nullsink_ingress_monitor": {"stat": {"isreg": True, "islnk": False, "uid": 0, "gid": 0, "mode": "0600"}},
    "nullsink_proxy_upstream": "127.0.0.1:8080",
    "nullsink_payments_upstream": "127.0.0.1:8081",
    "nullsink_wg_address": "10.77.0.1/32",
    "nullsink_ingress_address": {"stdout": json.dumps([{"addr_info": [
        {"family": "inet", "local": "10.77.0.1", "prefixlen": 32},
    ]}])},
}


def rejects(name, missing=(), **changes):
    variables = {key: value for key, value in (BASE | changes).items() if key not in missing}
    return {"name": name, "vars": variables, "block": deepcopy(GUARDS) + [{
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
tasks.append({"name": "Accept private mode", "vars": BASE | {"nullsink_origin_mode": "private"}, "block": deepcopy(GUARDS)})
tasks.append(rejects("Reject missing mode", missing=("nullsink_origin_mode",)))
for mode in ("", "public", None):
    tasks.append(rejects("Reject invalid mode", nullsink_origin_mode=mode))
tasks.append(rejects("Reject a changed canonical site boundary", nullsink_caddy_source="wrong header"))
for changes in ({"isreg": False}, {"islnk": True}, {"uid": 1000}, {"mode": "0644"}):
    tasks.append(rejects("Reject unsafe monitor file", nullsink_ingress_monitor={"stat": BASE["nullsink_ingress_monitor"]["stat"] | changes}))

for address in ("10.77.0.2/32", "10.77.0.1/24"):
    ip, prefix = address.split("/")
    tasks.append(rejects("Reject a mismatched live tunnel address", nullsink_ingress_address={"stdout": json.dumps([{"addr_info": [
        {"family": "inet", "local": ip, "prefixlen": int(prefix)},
    ]}])}))

with tempfile.TemporaryDirectory(prefix="nullsink-ingress-apply-test-") as directory:
    work = Path(directory)
    assignment = next(task for task in SOURCE["tasks"][-1]["block"] if "ansible.builtin.lineinfile" in task)
    monitor = work / "monitor.env"
    original = "NULLSINK_DOMAIN=monitor.example.invalid\nALERT_SECRET=synthetic-preserve-me\nOTHER=$(touch must-not-run)\n"
    monitor.write_text(original)
    monitor.chmod(0o600)
    for mode, name in [("private", "private_first"), ("private", "private_repeat"), ("transitional", "transitional")]:
        update = deepcopy(assignment)
        update["ansible.builtin.lineinfile"]["path"] = str(monitor)
        update["vars"] = {"nullsink_origin_mode": mode}
        update["register"] = name
        tasks.append(update)
        tasks.append({"name": "Read synthetic assignment fixture", "ansible.builtin.slurp": {"src": str(monitor)}, "register": "fixture"})
        expected = original + ("EDGE_HEALTH_BASE_URL=http://127.0.0.1:8083\n" if mode == "private" else "")
        tasks.append({"name": "Check exact assignment preservation", "ansible.builtin.assert": {"that": ["(fixture.content | b64decode) == expected"]}, "vars": {"expected": expected}})
    tasks.append({"name": "Check assignment repeat", "ansible.builtin.assert": {"that": ["private_first.changed", "not private_repeat.changed", "transitional.changed"]}})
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
    assert monitor.read_text() == original and monitor.stat().st_mode & 0o777 == 0o600
    # Exercise the real preflight against current, old and falsely-successful installed libraries.
    compatibility = next(task for task in SOURCE["tasks"] if task["name"] == "Require installed release probes to understand private-origin checks")
    command = compatibility["ansible.builtin.command"]["argv"]
    good = ROOT / "../../core/deploy/lib.sh"
    stale = work / "old-lib.sh"
    stale.write_text("edge_fetch() { curl -fsS --max-time 5 -o \"$2\" https://compatibility.invalid/rails; }\n")
    no_fetch = work / "no-fetch.sh"
    no_fetch.write_text("edge_fetch() { return 0; }\n")
    for library, accepted in [(good, True), (stale, False), (no_fetch, False)]:
        result = subprocess.run(command[:-1] + [str(library)], env=env, capture_output=True, text=True)
        assert (result.returncode == 0) == accepted, (library, result.stdout, result.stderr)
print(f"PASS: {len(tasks)} native guards/assignment cases; compatible probes accepted, old and no-fetch helpers refused.")
print("No host contacted; Linux firewall activation, systemd and live Caddy reconciliation still need staging qualification.")
