"""Exercise the real Ansible guards/template locally, with synthetic keys only."""

import base64
from copy import deepcopy
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

import yaml


ROOT = Path(__file__).resolve().parents[1]
SECRET = base64.b64encode(bytes(range(32))).decode()
OWN = base64.b64encode(bytes([42]) * 32).decode()
PEER = base64.b64encode(bytes([77]) * 32).decode()
SAVED = f"""[Interface]
PrivateKey = {SECRET}
Address = 10.77.0.2/32
ListenPort = 51820

[Peer]
PublicKey = {PEER}
AllowedIPs = 10.77.0.1/32
Endpoint = 203.0.113.10:51820
PersistentKeepalive = 25
"""
BASE = {
    "nullsink_wg_role": "edge",
    "nullsink_wg_address": "10.77.0.2/32",
    "nullsink_wg_peer_address": "10.77.0.1/32",
    "nullsink_wg_public_key": OWN,
    "nullsink_wg_peer_public_key": PEER,
    "nullsink_wg_peer_endpoint": "203.0.113.10:51820",
    "nullsink_wg_keepalive": 25,
    "nullsink_wg_saved": SAVED,
    "nullsink_wg_key": {"content": base64.b64encode(SECRET.encode()).decode()},
}


def guards():
    return [
        {"ansible.builtin.import_tasks": str(ROOT / "tasks" / f"wireguard-{name}.yml")}
        for name in ("inputs", "profile")
    ]


def rejects(name, *, guard_tasks=None, **changes):
    return {
        "name": name,
        "vars": BASE | changes,
        "block": (guards() if guard_tasks is None else deepcopy(guard_tasks)) + [{
            "name": "Unexpectedly accepted invalid fixture",
            "ansible.builtin.fail": {"msg": name},
        }],
        "rescue": [{
            "name": "Require rejection by an actual guard assertion",
            "ansible.builtin.assert": {"that": [
                "ansible_failed_task.action == 'ansible.builtin.assert'",
                "item.evaluated_to is defined and item.evaluated_to == false",
            ]},
            "loop": "{{ ansible_failed_result.results | default([ansible_failed_result]) | selectattr('failed', 'defined') | selectattr('failed') | list }}",
            "no_log": True,
        }],
    }


with tempfile.TemporaryDirectory(prefix="nullsink-wg-test-") as work:
    work = Path(work)
    tasks = []
    for keepalive in (0, 25):
        dest = work / f"wg-{keepalive}.conf"
        render = {"ansible.builtin.template": {
            "src": str(ROOT / "templates/wg-edge.conf.j2"),
            "dest": str(dest), "mode": "0600",
        }, "no_log": True, "diff": False}
        tasks.append({
            "name": f"Accept and render supported profile, keepalive {keepalive}",
            "vars": BASE | {"nullsink_wg_keepalive": keepalive},
            "block": guards() + [render, render | {"register": "second_render"}, {
                "ansible.builtin.assert": {"that": "not second_render.changed"},
            }],
        })
    tasks.append({"name": "Accept comments and whitespace", "vars": BASE | {
        "nullsink_wg_saved": "# operator comment\n" + SAVED.replace(
            "ListenPort = 51820", "  ListenPort = 51820 # port")}, "block": guards()})
    for value in ("10.77.0.2/24", "203.0.113.2/32", "10.77.0.256/32", "10.077.0.2/32"):
        tasks.append(rejects("Reject invalid address", nullsink_wg_address=value))
    tasks.append(rejects("Reject identical addresses", nullsink_wg_address=BASE["nullsink_wg_peer_address"]))
    for value in ("203.0.113.10:22", "203.0.113.999:51820", "203.000.113.10:51820", "example.invalid:51820", "203.0.113.10:51820\nPostUp = false"):
        tasks.append(rejects("Reject invalid endpoint", nullsink_wg_peer_endpoint=value))
    for value in (-1, 65536, True, "25"):
        tasks.append(rejects("Reject invalid keepalive", nullsink_wg_keepalive=value))
    tasks.append(rejects("Reject malformed public key", nullsink_wg_public_key="invalid"))
    tasks.append(rejects("Reject identical identities", nullsink_wg_public_key=PEER))
    for line in ("PostUp = false", "SaveConfig = true", "Table = off", "DNS = 1.1.1.1", "PresharedKey = " + SECRET, "unsupported-line"):
        tasks.append(rejects("Reject unsupported saved field", nullsink_wg_saved=SAVED + line + "\n"))
    for profile in (
        SAVED + f"\n[Peer]\nPublicKey = {OWN}\n",
        SAVED + "AllowedIPs = 10.77.0.3/32\n",
        SAVED.replace("ListenPort = 51820\n", ""),
        SAVED.replace("[Peer]\n", "").replace("[Interface]\n", "[Interface]\n[Peer]\n"),
        SAVED.replace(SECRET, OWN),
        SAVED.replace(PEER, OWN),
    ):
        tasks.append(rejects("Reject malformed or mismatched profile", nullsink_wg_saved=profile))
    tasks.append(rejects("Reject multiline private key", nullsink_wg_key={
        "content": base64.b64encode((SECRET + "\nPostUp = false").encode()).decode(),
    }))
    play = [{"name": "WireGuard adoption source checks", "hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": tasks}]
    # Execute each entrypoint's actual import, including its role selection. Synthetic
    # inventory membership catches a missing/wrong role without calling any host tasks.
    entry_cases = 0
    for filename, host, role in (
        ("adopt-wireguard.yml", "app_fixture", "app"),
        ("adopt-wireguard.yml", "edge_fixture", "edge"),
        ("prepare-app-ingress.yml", "localhost", "app"),
        ("configure-app-ingress.yml", "app_fixture", "app"),
        ("configure-edge-firewall.yml", "edge_fixture", "edge"),
    ):
        source = yaml.safe_load((ROOT / filename).read_text())[0]
        entry = deepcopy(next(task for task in source["tasks"] if
            task.get("ansible.builtin.import_tasks") == "tasks/wireguard-inputs.yml"))
        entry["ansible.builtin.import_tasks"] = str(ROOT / "tasks/wireguard-inputs.yml")
        # Do not supply the role in the fixture: the real entrypoint must select it.
        inputs = {key: value for key, value in BASE.items() if key != "nullsink_wg_role"}
        checks = [{"name": f"Accept {role} keepalive", "vars": inputs | {
            "nullsink_wg_keepalive": 25 if role == "app" else 0,
        }, "block": [deepcopy(entry)]}]
        if role == "app":
            for value in (0, 65535):
                rejection = rejects(f"Reject application keepalive {value}", guard_tasks=[entry],
                                    nullsink_wg_keepalive=value)
                rejection["vars"].pop("nullsink_wg_role")
                checks.append(rejection)
        entry_cases += len(checks)
        play.append({"name": f"Check {filename} as {role}", "hosts": host,
                     "connection": "local", "gather_facts": False, "tasks": checks})
    play_path = work / "test.yml"
    play_path.write_text(yaml.safe_dump(play, sort_keys=False))
    play_path.chmod(0o600)
    inventory_path = work / "inventory.yml"
    inventory_path.write_text(yaml.safe_dump({"all": {
        "hosts": {"localhost": {}},
        "children": {"nullsink_app": {"hosts": {"app_fixture": {}}},
                     "nullsink_edge": {"hosts": {"edge_fixture": {}}}},
    }}))
    env = os.environ | {"ANSIBLE_HOME": str(work / "ansible-home"), "ANSIBLE_NOCOLOR": "1"}
    binary = shutil.which("ansible-playbook")
    if not binary:
        raise SystemExit("Activate the pinned Ansible environment first.")
    result = subprocess.run([binary, "-i", str(inventory_path), str(play_path)], env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if SECRET in result.stdout:
        raise SystemExit("FAIL: synthetic private key leaked in Ansible output (output withheld).")
    if result.returncode:
        print(result.stdout)
        raise SystemExit(result.returncode)
    for keepalive in (0, 25):
        dest = work / f"wg-{keepalive}.conf"
        config = dest.read_text()
        assert dest.stat().st_mode & 0o777 == 0o600
        assert f"PrivateKey = {SECRET}\n" in config
        assert f"PublicKey = {PEER}\n" in config
        assert "Address = 10.77.0.2/32\n" in config
        assert "AllowedIPs = 10.77.0.1/32\n" in config
        assert "Endpoint = 203.0.113.10:51820\n" in config
        assert ("PersistentKeepalive" in config) == (keepalive != 0)
    print(f"PASS: {len(tasks)} profile/input cases; real template, unchanged second renders, mode 0600, no key disclosure.")
    print(f"PASS: {entry_cases} keepalive cases through all four entrypoints' actual input imports; application 25 required, edge zero accepted.")
    print("No live hosts contacted; kernel WireGuard changes and reboot recovery are not tested here.")
