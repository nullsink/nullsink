"""Native candidate rendering plus real Caddy ingress checks on loopback only."""

from contextlib import contextmanager
from copy import deepcopy
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time

import yaml


ROOT = Path(__file__).resolve().parents[1]


def run(argv, env):
    result = subprocess.run(argv, env=env, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    return result.stdout


class Backend(BaseHTTPRequestHandler):
    def do_GET(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = json.dumps({
            "world": self.server.world,
            "forwarded_for": self.headers.get("X-Forwarded-For"),
            "authorization": "Authorization" in self.headers,
            "api_key": "X-Api-Key" in self.headers,
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=3600")
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET

    def log_message(self, *_args):
        pass


def visit(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from visit(child)
    elif isinstance(value, list):
        for child in value:
            yield from visit(child)


def request(port, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
    try:
        conn.request("GET" if body is None else "POST", path, body=body, headers={"Host": "edge.example.invalid"} | (headers or {}))
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        conn.close()


@contextmanager
def caddy(private, peer, ports, work, env, webroot=None):
    server = deepcopy(private)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server["listen"] = [f"127.0.0.1:{port}"]
    for node in visit(server):
        if webroot is not None and node.get("root") == "/var/www/nullsink/current-web":
            node["root"] = str(webroot)
        if "remote_ip" in node:
            node["remote_ip"]["ranges"] = [peer]
        if node.get("dial") in ports:
            node["dial"] = f"127.0.0.1:{ports[node['dial']]}"
    config = {"admin": {"disabled": True}, "apps": {"http": {"servers": {"private": server}}}}
    config_path = work / "runtime.json"
    config_path.write_text(json.dumps(config))
    with (work / "caddy.log").open("w+") as log:
        process = subprocess.Popen(["caddy", "run", "--config", str(config_path)], env=env, stdout=log, stderr=log)
        try:
            for _ in range(50):
                if process.poll() is not None:
                    log.seek(0)
                    raise RuntimeError(log.read())
                try:
                    request(port, "/healthz")
                    break
                except (OSError, http.client.HTTPException):
                    time.sleep(0.1)
            else:
                raise RuntimeError("Loopback Caddy did not become ready")
            yield port
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


with tempfile.TemporaryDirectory(prefix="nullsink-ingress-test-") as temp:
    work = Path(temp)
    env = os.environ | {"ANSIBLE_HOME": str(work / "ansible"), "ANSIBLE_NOCOLOR": "1", "XDG_DATA_HOME": str(work / "data"), "XDG_CONFIG_HOME": str(work / "config")}
    configs, firewalls = {}, {}
    for mode in ("transitional", "private"):
        candidate_dir = work / mode
        variables = {"nullsink_origin_host": "app_test", "nullsink_domain": "origin.example.invalid",
                     "nullsink_candidate_dir": str(candidate_dir), "nullsink_origin_mode": mode}
        selected_inventory = ROOT / "wireguard.example.yml"
        if mode == "private":
            inventory = yaml.safe_load(selected_inventory.read_text())
            inventory["all"]["children"]["nullsink_app"]["hosts"]["app_test"]["nullsink_origin_mode"] = "private"
            selected_inventory = work / "private-inventory.yml"
            selected_inventory.write_text(yaml.safe_dump(inventory))
            variables.pop("nullsink_origin_mode")
        command = ["ansible-playbook", "-i", str(selected_inventory), str(ROOT / "prepare-app-ingress.yml"), "-e", json.dumps(variables)]
        run(command, env)
        second = run(command, env)
        assert re.search(r"localhost\s+:.*changed=0\s+unreachable=0\s+failed=0", second), second
        source = (candidate_dir / "Caddyfile").read_text()
        assert "{$NULLSINK_" not in source
        for name in ("Caddyfile", "nftables.conf", "caddy-wg-edge.conf"):
            assert (candidate_dir / name).stat().st_mode & 0o777 == 0o600
        configs[mode] = json.loads(run(["caddy", "adapt", "--adapter", "caddyfile", "--config", str(candidate_dir / "Caddyfile")], env))
        firewalls[mode] = (candidate_dir / "nftables.conf").read_text()

    # Inventory selection is shared by prepare/apply; it must not silently default to public ingress.
    inventory = yaml.safe_load((ROOT / "wireguard.example.yml").read_text())
    inventory["all"]["children"]["nullsink_app"]["hosts"]["app_test"].pop("nullsink_origin_mode")
    inventory_path = work / "no-mode.yml"
    inventory_path.write_text(yaml.safe_dump(inventory))
    for label, supplied in [("missing", {}), ("invalid", {"nullsink_origin_mode": "public"}),
                            ("blank", {"nullsink_origin_mode": ""}),
                            ("changed-header", {"nullsink_origin_mode": "private", "nullsink_caddy_source": "wrong header"})]:
        destination = work / ("refused-" + label)
        inputs = {"nullsink_origin_host": "app_test", "nullsink_domain": "origin.example.invalid", "nullsink_candidate_dir": str(destination)} | supplied
        result = subprocess.run(["ansible-playbook", "-i", str(inventory_path), str(ROOT / "prepare-app-ingress.yml"), "-e", json.dumps(inputs)], env=env, text=True, capture_output=True)
        assert result.returncode != 0 and not destination.exists(), (label, result.stdout, result.stderr)

    private_servers = configs["private"]["apps"]["http"]["servers"].values()
    assert {tuple(server["listen"]) for server in private_servers} == {("10.77.0.1:8082",), ("127.0.0.1:8083",)}
    assert "tls" not in configs["private"]["apps"]
    assert not any("tls_connection_policies" in server for server in private_servers)
    private = next(server for server in private_servers if server["listen"] == ["10.77.0.1:8082"])
    local = next(server for server in private_servers if server["listen"] == ["127.0.0.1:8083"])
    transitional_servers = configs["transitional"]["apps"]["http"]["servers"].values()
    assert private == next(server for server in transitional_servers if server["listen"] == ["10.77.0.1:8082"])
    assert any(":443" in server["listen"] for server in transitional_servers)
    assert firewalls["private"] == firewalls["transitional"].replace("\t\ttcp dport { 80, 443 } accept\n", "")
    assert "tcp dport { 80, 443 } accept" in firewalls["transitional"]
    peers = [node["remote_ip"]["ranges"] for node in visit(private) if "remote_ip" in node]
    assert peers == [["10.77.0.2/32"]], peers
    assert not any(node.get("handler") == "file_server" for node in visit(private))
    servers = []
    ports = {}
    try:
        for world, destination in (("proxy", "127.0.0.1:8080"), ("payments", "127.0.0.1:8081")):
            backend = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
            backend.world = world
            threading.Thread(target=backend.serve_forever, daemon=True).start()
            servers.append(backend)
            ports[destination] = backend.server_port
        webroot = work / "website"
        for name in ("index.html", "fund/index.html", "_assets/test.js", "404.html"):
            target = webroot / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("fixture " + name)
        with caddy(local, "127.0.0.1/32", ports, work, env, webroot) as port:
            for path, name in [("/", "index.html"), ("/fund/", "fund/index.html"), ("/_assets/test.js", "_assets/test.js")]:
                status, _headers, body = request(port, path)
                assert status == 200 and body == ("fixture " + name).encode(), (path, status, body)
            assert request(port, "/rails")[0] == 200
            assert request(port, "/healthz")[0] == 404
        with caddy(private, "127.0.0.1/32", ports, work, env) as port:
            routes = [("/v1/models", "proxy", None), ("/balance", "proxy", None), ("/rails", "payments", None),
                      ("/buy", "payments", b"{}"), ("/order-status", "payments", b"{}")]
            for path, world, payload in routes:
                sent = {"X-Forwarded-For": "203.0.113.99"}
                if path != "/v1/models":
                    sent.update({"Authorization": "Bearer synthetic", "X-Api-Key": "synthetic"})
                status, headers, body = request(port, path, payload, headers=sent)
                expected = {"world": world, "forwarded_for": None, "authorization": path == "/balance", "api_key": path == "/balance"}
                assert status == 200 and json.loads(body) == expected, (path, status, body)
                if path == "/balance" or world == "payments":
                    assert headers.get("Cache-Control") == "no-store"
            for path in ("/", "/fund/", "/healthz", "/config/", "/v1/unknown"):
                assert request(port, path)[0] == 404, path
            for path in ("/buy", "/order-status"):
                status, headers, body = request(port, path, b"x" * 4097)
                assert status == 413 and json.loads(body) == {"error": "payload_too_large"}
                assert headers.get("Cache-Control") == "no-store"
            for backend in servers:
                backend.shutdown()
                backend.server_close()
            servers.clear()
            for path, world, payload in routes:
                status, headers, body = request(port, path, payload)
                assert status == 503 and json.loads(body) == {"error": world + "_error"}, (path, status, body)
                assert headers.get("Cache-Control") == "no-store"
        with caddy(private, "127.0.0.2/32", ports, work, env) as port:
            for path in ("/rails", "/healthz"):
                status, _headers, body = request(port, path, headers={"X-Forwarded-For": "127.0.0.2", "Forwarded": "for=127.0.0.2"})
                assert status == 403, (path, status, body)
    finally:
        for backend in servers:
            backend.shutdown()
            backend.server_close()
    print("PASS: both origin modes and unchanged rerenders; missing/invalid inputs refused before writes; private listeners have no public TLS; loopback website/assets/API; tunnel bind and peer ACL; API routing, denied routes, header and cache policy, body cap and outage envelope.")
    print("Runtime tests use remapped loopback fixtures. Linux firewall behavior and staging handover are not exercised.")
