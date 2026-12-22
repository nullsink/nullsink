"""Exercise the real Ansible website tasks with local HTTP release/site fixtures.

Only Cosign's external signature boundary is substituted, using the shared fixture.
All downloads, checksum/layout validation, extraction, activation and HTTP checks run.
"""

import functools
import grp
import http.server
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from urllib.parse import urlsplit


REPO = Path(__file__).resolve().parents[3]
TASKS = REPO / "infra/ansible/tasks/web-release.yml"
FIXTURES = REPO / "core/test/fixtures/release-verification.sh"


class FixtureHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        replacement = self.server.replacements.get(urlsplit(self.path).path)
        if replacement is not None:
            self.send_response(200)
            self.send_header("Content-Length", str(len(replacement)))
            self.end_headers()
            self.wfile.write(replacement)
            return
        super().do_GET()


class WebReleaseTasks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ansible = os.environ.get("ANSIBLE_PLAYBOOK") or shutil.which("ansible-playbook")
        if not cls.ansible:
            raise RuntimeError("Install Ansible or set ANSIBLE_PLAYBOOK to its executable")
        if not TASKS.is_file():
            raise RuntimeError(f"Missing production tasks: {TASKS}")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="nullsink-web-release-test.")
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.web = self.work / "web"
        self.cache = self.work / "cache"
        self.http = self.work / "http"
        self.http.mkdir()
        (self.http / "site").symlink_to(self.web / "current-web")
        self.bin = self.work / "bin"
        self.environment = dict(os.environ)
        subprocess.run(
            ["bash", "-c", 'source "$1"; fixture_cosign "$2"', "fixture", str(FIXTURES), str(self.bin)],
            check=True,
            capture_output=True,
            text=True,
        )
        self.environment.update(
            PATH=f"{self.bin}{os.pathsep}{self.environment.get('PATH', '')}",
            ANSIBLE_HOME=str(self.work / "ansible-home"),
            ANSIBLE_LOCAL_TEMP=str(self.work / "ansible-local"),
            ANSIBLE_REMOTE_TEMP=str(self.work / "ansible-remote"),
            ANSIBLE_NOCOLOR="1",
        )
        self.server = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), functools.partial(FixtureHandler, directory=str(self.http))
        )
        self.server.replacements = {}
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.play = self.work / "playbook.json"
        self.play.write_text(json.dumps([{
            "name": "Local native website release task qualification",
            "hosts": "localhost",
            "gather_facts": False,
            "connection": "local",
            "tasks": [{"ansible.builtin.include_tasks": str(TASKS)}],
        }]))

    def stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def release(self, tag, marker, *, source="gitlab", signer=None, missing_reference=False,
                malformed_archive=False, bad_signature=False):
        root = self.work / f"build-{tag}" / "dist"
        root.mkdir(parents=True)
        script = f"_assets/app.{marker}.js"
        style = f"assets/site.{marker}.css"
        for route in ("", "fund", "models", "api", "privacy", "terms"):
            page = root / route / "index.html"
            page.parent.mkdir(parents=True, exist_ok=True)
            page.write_text(
                f'<!doctype html><title>{marker} {route}</title>'
                f'<link rel="stylesheet" href="/{style}">'
                f'<script src="/{script}"></script><a href="/fund/">Fund</a>\n'
            )
        (root / "404.html").write_text('<!doctype html><a href="/">Home</a>\n')
        for relative, content in {
            ".nullsink-site-contract-v1": "canonical-static-site-v1\n",
            ".well-known/security.txt": "Contact: mailto:security@example.invalid\n",
            ".well-known/security-pgp.asc": "fixture public key\n",
            "favicon.ico": "fixture icon\n",
            "favicon.svg": "fixture svg\n",
            "apple-touch-icon.png": "fixture apple icon\n",
            "og.png": "fixture og\n",
            "robots.txt": "User-agent: *\nAllow: /\n",
            "sitemap-index.xml": "<sitemapindex/>\n",
            "sitemap-0.xml": "<urlset/>\n",
            script: f'console.log("{marker}");\n',
            style: f"/* {marker} */ body {{ color: black; }}\n",
        }.items():
            file = root / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(content)
        if missing_reference:
            (root / script).unlink()
        if source == "github":
            destination = self.http / "github.com/nullsink/nullsink/releases/download" / tag
        else:
            destination = self.http / "gitlab.com/c99e/nullsink/-/releases" / tag / "downloads"
        destination.mkdir(parents=True)
        archive = destination / f"nullsink-ui-{tag}.tar.gz"
        if malformed_archive:
            archive.write_bytes(b"This is checksummed but is not an archive.\n")
        else:
            with tarfile.open(archive, "w:gz") as package:
                package.add(root, arcname="dist")
        subprocess.run(
            ["bash", "-c", 'source "$1"; fixture_release_manifest "$2" "$3"',
             "fixture", str(FIXTURES), str(destination), tag],
            env={**self.environment, "FIXTURE_SIGNER": signer or source},
            check=True, capture_output=True, text=True,
        )
        if bad_signature:
            (destination / "SHA256SUMS.sigstore.json").write_text('{"wrongSignature":true}\n')
        return root

    def apply(self, tag, *, initial=False, success=True):
        variables = {
            "ansible_python_interpreter": sys.executable,
            "nullsink_web_tag": tag,
            "nullsink_web_base": str(self.web),
            "nullsink_web_cache": str(self.cache),
            "nullsink_web_tools": str(REPO / "core/deploy"),
            "nullsink_web_owner": pwd.getpwuid(os.getuid()).pw_name,
            "nullsink_web_group": grp.getgrgid(os.getgid()).gr_name,
            # Keep the real public host and path in the loopback request to test both defaults.
            "nullsink_web_release_url": self.url + "/{{ nullsink_web_public_release_url | regex_replace('^https://', '') }}",
            "nullsink_web_initial_install": initial,
            "nullsink_web_domain": "localhost",
            "nullsink_web_probe_url": f"{self.url}/site",
            "nullsink_web_probe_resolve": f"localhost:{self.server.server_port}:127.0.0.1",
        }
        extra = self.work / "variables.json"
        extra.write_text(json.dumps(variables))
        result = subprocess.run(
            [self.ansible, "-i", "localhost,", str(self.play), "--extra-vars", f"@{extra}"],
            cwd=REPO, env=self.environment, capture_output=True, text=True, timeout=180,
        )
        output = result.stdout + result.stderr
        if success:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertNotEqual(result.returncode, 0, output)
        self.assertEqual(list(self.web.glob("*.new")), [], output)
        return output

    def retained_roots(self):
        return sorted(path.name for path in self.web.glob("web-*") if path.is_dir())

    def test_first_install_and_identical_retry_preserve_activation(self):
        source = self.release("v1.24.0", "old")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        target = current.readlink()
        identity = current.lstat().st_ino
        retained = self.retained_roots()
        self.assertEqual((current / "index.html").read_bytes(), (source / "index.html").read_bytes())
        self.assertEqual(len(retained), 1)
        self.apply("v1.24.0")
        self.assertEqual(current.readlink(), target)
        self.assertEqual(current.lstat().st_ino, identity)
        self.assertEqual(self.retained_roots(), retained)

    def test_same_release_repairs_permission_drift_without_switching(self):
        self.release("v1.24.0", "old")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        target = current.readlink()
        identity = current.lstat().st_ino
        retained = self.retained_roots()
        for directory in (current, current / "fund", current / "_assets"):
            directory.chmod(0o700)
        for file in (current / "index.html", current / "fund/index.html", current / "_assets/app.old.js"):
            file.chmod(0o600)
        self.apply("v1.24.0")
        self.assertEqual(current.readlink(), target)
        self.assertEqual(current.lstat().st_ino, identity)
        self.assertEqual(self.retained_roots(), retained)
        for directory in (current, current / "fund", current / "_assets"):
            self.assertEqual(directory.stat().st_mode & 0o7777, 0o755)
        for file in (current / "index.html", current / "fund/index.html", current / "_assets/app.old.js"):
            self.assertEqual(file.stat().st_mode & 0o7777, 0o644)

    def test_wrong_signature_never_changes_current_site(self):
        self.release("v1.24.0", "old")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        old = current.readlink()
        retained = self.retained_roots()
        self.release("v1.24.1", "new", bad_signature=True)
        output = self.apply("v1.24.1", success=False)
        self.assertIn("release signature verification failed", output)
        self.assertEqual(current.readlink(), old)
        self.assertEqual(self.retained_roots(), retained)

        self.release("v1.32.1", "new", source="github", signer="gitlab")
        output = self.apply("v1.32.1", success=False)
        self.assertIn("release signature verification failed", output)
        self.assertEqual(current.readlink(), old)
        self.assertEqual(self.retained_roots(), retained)

    def test_unsupported_tag_fails_before_download(self):
        output = self.apply("v1.14.8", initial=True, success=False)
        self.assertIn("unsupported release tag", output)
        self.assertFalse(self.cache.exists())

    def test_bad_archive_and_missing_reference_never_change_current_site(self):
        self.release("v1.24.0", "old")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        old = current.readlink()
        retained = self.retained_roots()
        for tag, options in (
            ("v1.24.1", {"malformed_archive": True}),
            # The old site has app.old.js: it must not repair a broken new release's references.
            ("v1.24.2", {"missing_reference": True}),
        ):
            with self.subTest(tag=tag):
                self.release(tag, "old", **options)
                output = self.apply(tag, success=False)
                self.assertIn("Extract the authenticated website", output)
                if options.get("missing_reference"):
                    self.assertIn("references missing local asset", output)
                self.assertEqual(current.readlink(), old)
                self.assertEqual(self.retained_roots(), retained)

    def test_forward_and_rollback_across_forges_keep_both_generations_of_assets(self):
        old = self.release("v1.32.0", "old")
        self.release("v1.32.1-rc.1", "new", source="github")
        self.apply("v1.32.0", initial=True)
        current = self.web / "current-web"
        original = current.resolve()
        self.apply("v1.32.1-rc.1")
        forward = current.resolve()
        self.assertNotEqual(forward, original)
        for marker in ("old", "new"):
            self.assertTrue((current / f"_assets/app.{marker}.js").is_file())
            self.assertTrue((current / f"assets/site.{marker}.css").is_file())
        forward_document = (forward / "index.html").read_bytes()
        self.apply("v1.32.0")
        self.assertEqual((current / "index.html").read_bytes(), (old / "index.html").read_bytes())
        self.assertEqual((forward / "index.html").read_bytes(), forward_document)
        self.assertTrue(original.is_dir())
        for marker in ("old", "new"):
            self.assertTrue((current / f"_assets/app.{marker}.js").is_file())
            self.assertTrue((current / f"assets/site.{marker}.css").is_file())
        roots = self.retained_roots()
        self.apply("v1.32.0")
        self.assertEqual(self.retained_roots(), roots)

    def test_post_activation_http_failure_allows_explicit_rollback(self):
        old = self.release("v1.24.0", "old")
        new = self.release("v1.24.1", "new")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        original = current.resolve()
        self.server.replacements = {"/site/": b"Wrong body despite HTTP 200\n"}
        output = self.apply("v1.24.1", success=False)
        self.assertIn("differ", output)
        failed_candidate = current.resolve()
        self.assertNotEqual(failed_candidate, original)
        self.assertEqual((current / "index.html").read_bytes(), (new / "index.html").read_bytes())
        self.assertEqual((original / "index.html").read_bytes(), (old / "index.html").read_bytes())
        self.server.replacements = {}
        self.apply("v1.24.0")
        self.assertEqual((current / "index.html").read_bytes(), (old / "index.html").read_bytes())
        self.assertTrue(original.is_dir())
        self.assertTrue(failed_candidate.is_dir())
        for marker in ("old", "new"):
            self.assertTrue((current / f"_assets/app.{marker}.js").is_file())
            self.assertTrue((current / f"assets/site.{marker}.css").is_file())

    def test_http_200_with_wrong_document_or_asset_bytes_is_refused(self):
        self.release("v1.24.0", "old")
        self.apply("v1.24.0", initial=True)
        current = self.web / "current-web"
        target = current.readlink()
        retained = self.retained_roots()
        for route in ("/site/", "/site/fund/", "/site/_assets/app.old.js", "/site/assets/site.old.css"):
            with self.subTest(route=route):
                # Include the clean-URL form to accommodate /fund and /fund/ probes.
                self.server.replacements = {route: b"Wrong body despite HTTP 200\n", route.rstrip("/"): b"Wrong body despite HTTP 200\n"}
                output = self.apply("v1.24.0", success=False)
                self.assertIn("differ", output)
                self.assertEqual(current.readlink(), target)
                self.assertEqual(self.retained_roots(), retained)
                self.server.replacements = {}


if __name__ == "__main__":
    unittest.main()
