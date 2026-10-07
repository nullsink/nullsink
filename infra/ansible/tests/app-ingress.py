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


ROOT = Path(__file__).resolve().parents[1]


def run(argv, env):
    result = subprocess.run(argv, env=env, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    return result.stdout


class Backend(BaseHTTPRequestHandler):
    def do_GET(self):
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = json.dumps({"world": self.server.world, "forwarded_for": self.headers.get("X-Forwarded-For")}).encode()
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
def caddy(private, peer, ports, work, env):
    server = deepcopy(private)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server["listen"] = [f"127.0.0.1:{port}"]
    for node in visit(server):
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
    candidate_dir = work / "candidates"
    command = ["ansible-playbook", "-i", str(ROOT / "wireguard.example.yml"), str(ROOT / "prepare-app-ingress.yml"), "-e", json.dumps({"nullsink_origin_host": "app_test", "nullsink_domain": "origin.example.invalid", "nullsink_candidate_dir": str(candidate_dir)})]
    run(command, env)
    second = run(command, env)
    assert re.search(r"localhost\s+:.*changed=0\s+unreachable=0\s+failed=0", second), second
    source = (candidate_dir / "Caddyfile").read_text()
    assert "{$NULLSINK_" not in source
    for name in ("Caddyfile", "nftables.conf", "caddy-wg-edge.conf"):
        assert (candidate_dir / name).stat().st_mode & 0o777 == 0o600
    adapted = json.loads(run(["caddy", "adapt", "--adapter", "caddyfile", "--config", str(candidate_dir / "Caddyfile")], env))
    private = next(server for server in adapted["apps"]["http"]["servers"].values() if server["listen"] == ["10.77.0.1:8082"])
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
        with caddy(private, "127.0.0.1/32", ports, work, env) as port:
            for path, world in (("/v1/models", "proxy"), ("/balance", "proxy"), ("/rails", "payments"), ("/buy", "payments")):
                status, headers, body = request(port, path, headers={"X-Forwarded-For": "203.0.113.99"})
                assert status == 200 and json.loads(body) == {"world": world, "forwarded_for": None}, (path, status, body)
                if path == "/balance":
                    assert headers.get("Cache-Control") == "no-store"
            for path in ("/", "/fund/", "/healthz", "/config/", "/v1/unknown"):
                assert request(port, path)[0] == 404, path
            status, _headers, body = request(port, "/buy", b"x" * 4097)
            assert status == 413 and json.loads(body) == {"error": "payload_too_large"}
            for backend in servers:
                backend.shutdown()
                backend.server_close()
            servers.clear()
            status, _headers, body = request(port, "/v1/models")
            assert status == 503 and json.loads(body) == {"error": "proxy_error"}
        with caddy(private, "127.0.0.2/32", ports, work, env) as port:
            for path in ("/rails", "/healthz"):
                status, _headers, body = request(port, path, headers={"X-Forwarded-For": "127.0.0.2", "Forwarded": "for=127.0.0.2"})
                assert status == 403, (path, status, body)
    finally:
        for backend in servers:
            backend.shutdown()
            backend.server_close()
    print("PASS: native render and unchanged rerender; private bind and peer ACL; API routing, denied routes, forwarded-header stripping, balance cache, body cap and outage envelope.")
    print("Runtime tests use remapped loopback fixtures. Linux firewall behavior and staging handover are not exercised.")
