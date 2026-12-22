# Website releases on a dedicated edge

`deploy-web.yml` installs only the selected website. Run it from a reviewed, pinned checkout containing
`core/deploy/verify-release.sh`, `lib.sh` and `install-cosign.sh`. Ansible copies those trusted helpers;
the release download does not supply its own verifier. Use the controller requirements in
`requirements.txt`. Supported target: a dedicated Ubuntu 26.04 x86-64 edge with Python and sudo.

Keep the normal application deployment separate. Apply a compatible application release first, then
its website on the edge. Test the actual forward/rollback pair before adopting this sequence in
production. One operator runs one website apply per edge at a time.

## Inputs and commands

Use a private inventory with the `nullsink_edge` group, SSH alias/user and `nullsink_domain`:

```yaml
nullsink_edge:
  hosts:
    edge_test:
      ansible_host: edge-ssh-alias
      ansible_user: operator
      ansible_python_interpreter: /usr/bin/python3
      nullsink_domain: staging.example.invalid
```

The same inventory can later supply Caddy's qualified private upstreams. Keep host-key checking enabled.

```sh
# First website installation, BEFORE Caddy starts. This qualifies bytes on disk only.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/deploy-web.yml --limit edge_test \
  -e nullsink_web_tag=vX.Y.Z -e '{"nullsink_web_initial_install": true}'

# After Caddy, TLS and the private API path are configured: routine release / verification.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/deploy-web.yml --limit edge_test \
  -e nullsink_web_tag=vX.Y.Z
```

First-install mode refuses an existing current website or active Caddy. Routine applies require Caddy
and check TLS with the configured hostname resolved to edge loopback. `--check` is preflight only:
it does not establish signature validity, predicted file changes or HTTP health.

## Installation and verification

The trusted verifier selects the download source and required signer from the explicit tag. The edge
uses GitLab for supported tags through `v1.32.0` and GitHub Releases for higher versions, including
`v1.32.1-rc.1`. A missing asset or wrong signer stops the apply without switching release sources.
To use a mirror, pass `-e nullsink_web_release_url=https://mirror.example/releases` and preserve
the selected source’s URL layout.

The playbook provisions the pinned Cosign when absent; an existing verifier is a trusted host prerequisite.
An incompatible verifier fails verification. Missing artifacts are downloaded into a root-private cache
at `/var/lib/nullsink-edge/releases/<tag>`. Every apply authenticates the cached manifest and verifies
the selected archive before extraction. A corrupt cache fails closed; inspect/remove the affected cache
files deliberately before retrying. No unsigned path or automatic latest-release selection exists.

A fresh candidate is extracted beside retained releases. The shared validator requires the complete
site and its local references before retained `/assets` and `/_assets` files are added. Conflicting
immutable assets fail preparation. The complete candidate is compared with the current root; the same
tag and identical contents leave the pointer unchanged; ownership and permissions are still reconciled.
Changed content is promoted into a unique
`web-<tag>.<id>` directory, then the native Ansible file module atomically replaces `current-web`.
Existing release roots are never overwritten. Caddy needs no restart for this switch.

After activation, the root/funding HTML and all JS/CSS are fetched through local Caddy with valid TLS
and compared byte-for-byte against the authenticated candidate. A wrong HTTP 200 body fails. These
checks do not establish private API routing, browser behavior, streaming or application compatibility;
those belong in the integration rehearsal.

## Failure and rollback

Download, signature, extraction or layout failures leave the active site unchanged. A post-activation
HTTP failure stops the play and can leave the candidate selected: correct routing or explicitly reapply
the previously qualified tag. There is no automatic multi-host rollback or crash journal.

Rollback uses the same routine command with the previous tag. It revalidates cached signed files,
stages a fresh copy and preserves newer hashed assets for browsers holding newer HTML. Blindly switching
to an untouched old directory would lose that protection. The cache and previous directories are kept;
there is no automatic deletion. A failed/interrupted operation may leave a `.new` directory; after
confirming no apply is running, remove only the abandoned temporary directory. A rerun creates a fresh
candidate and ignores `.new` roots when retaining assets.

Do not delete retained cache/roots until the release and recovery checks are complete. This operation
never changes application binaries, financial stores, Caddy policy, firewall rules or WireGuard.

## Local source tests

```sh
python3 -m pip install -r infra/ansible/requirements.txt
python3 -m unittest discover -s infra/ansible/tests -p test_web_release.py -v
```

The tests use actual native Ansible tasks, a local HTTP fixture and the existing test-only Cosign
boundary. They do not qualify cryptographic signing (covered by release verification) or a live edge.
GNU tar is required (`brew install gnu-tar` on macOS); `ANSIBLE_PLAYBOOK` can select a private controller
installation. No remote inventory is used.
