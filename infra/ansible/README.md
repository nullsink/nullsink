# Ansible edge configuration

These playbooks manage dedicated edge hosts and an existing application's private ingress using
ordinary Ansible modules over SSH. systemd continues to run the services. Edge targets are
**Ubuntu 26.04 x86-64**; real inventory, keys and environment-specific records stay outside source
control. Each play has a separate mutation boundary; there is no single host-migration command.

## Operation order

Prepare SSH/sudo, Python, provider-console recovery and the initial reviewed firewall on the new edge.
Establish and test the dedicated `wg-edge` tunnel before adopting it; these playbooks do not provision
VPSs or generate new WireGuard identities. Verify the existing application's release tools support
[infrastructure configuration ownership](../../core/deploy/HOST-CONFIG.md) before its handover.

| Operation | Guide and prerequisite |
| --- | --- |
| Adopt the working tunnel, one host at a time | [WireGuard adoption](wireguard-adoption.md); preserves existing keys and `wg0`. |
| Install the initial signed website while Caddy is inactive | [Website releases](website-release.md); explicit first-install mode verifies disk contents. |
| Adopt the edge firewall and permit public TCP 80/443 | [Edge firewall](edge-firewall.md); inspect existing tables and prepare first-apply recovery. |
| Prepare and hand over the app's private listener | [Application ingress](app-ingress.md); validate candidates and complete the locked operator handover before routine apply. |
| Configure edge Caddy | Commands below; requires the verified website, working private API ingress and a hostname ready for ACME/TLS. |
| Verify or update the signed website through active Caddy | [Website releases](website-release.md); routine mode compares served HTML/JS/CSS with the selected release. |

The first website installation can precede network adoption, but it does not qualify HTTPS. Caddy
needs `/var/www/nullsink/current-web` (including `/fund/index.html` and `/404.html`) and reachable
private upstreams before its apply. The application's loopback services are not reachable merely
because a WireGuard link exists. Application ingress requires an explicit transitional/private mode.
Transitional retains the existing public site; private uses edge-only WireGuard APIs plus loopback
release checks. Qualify compatible signed tooling before selecting private mode. Public DNS/certificate
cutover and live origin isolation require the separately reviewed rollout in the application ingress guide.

For subsequent application/website releases, use the [application operations guide](../../core/deploy/README.md)
and then the routine edge website operation. Qualify each change in staging before production. Record
the exact checkout, release tags, private inventory identity, commands, checks and recovery result for
each target; successful staging execution is not evidence that the production host has been changed.

## Edge Caddy use

Use Python 3.12–3.14 and a private controller environment:

```sh
python3 -m venv ~/.local/share/nullsink/ansible-venv
source ~/.local/share/nullsink/ansible-venv/bin/activate
pip install -r infra/ansible/requirements.txt
```

Run from the reviewed checkout root. `ansible --version` reports the selected configuration
file; review it before connecting to a host. The commands below need no project-specific
`ansible.cfg`. Keep host-key checking enabled and avoid callbacks/debugging that capture secret
task variables.

If isolating a controller run, point `ANSIBLE_CONFIG` at a real INI-format `.cfg` file, not
`/dev/null`. Leave `ANSIBLE_CALLBACKS_ENABLED` unset when no additional callbacks are wanted;
an empty-string override is not equivalent to unsetting it. Keep SSH control sockets in a short,
user-owned mode-0700 directory. The usual `~/.ansible/cp` location is suitable; a deeply nested
`ANSIBLE_HOME` may make its default socket path too long. In that case, set
`ANSIBLE_SSH_CONTROL_PATH_DIR` to a short private directory, not the shared temporary directory
itself. These are controller settings and do not require changes on managed hosts.

Copy [inventory.example.yml](./inventory.example.yml) outside the checkout and set the edge SSH
address, domain and already qualified proxy/payments ingress addresses. Both upstream values may
point to one private ingress listener if it correctly routes the two trust domains. Use a reviewed,
pinned checkout for apply and repair. Host-key checking stays enabled. Use `--ask-become-pass` if needed.

```sh
# Parse only; no host connection.
ansible-playbook -i infra/ansible/inventory.example.yml infra/ansible/configure.yml --syntax-check

# Check inventory, host role and preinstalled UI; this is not a full dry run.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/configure.yml --limit edge_test --check

# Configure the disposable edge and check its HTTPS routes.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/configure.yml --limit edge_test
```

Check mode performs only preflight checks. On a fresh host it cannot install the repository's
Python dependency or Caddy, so it does not predict configuration changes or validate/activate the
rendered policy. The localhost render test below supplies that separate source check.

The playbook refuses `/opt/nullsink`, an existing application ownership marker, or the old Caddy
environment drop-in. It installs the official signed Caddy package repository and Caddy **2.11.4**,
matching the route-test binary pinned by CI. It renders one self-contained Caddyfile from the shared
[route policy](../../core/deploy/Caddyfile), preserving the normal loopback defaults for existing
application deployments. Only the domain, fixed webroot and two explicit upstreams are substituted;
there is no duplicate route policy or edge environment drop-in. It retains Caddy's 70-second shutdown
window and enables/starts the service.

## Failure and reapply

Ansible validates a temporary Caddyfile before replacing the live file and retains a timestamped
backup when it changes. It compares the adapted desired policy with Caddy's loopback admin endpoint
on every apply and reloads only when they differ. A rerun therefore catches interruption after a
file write but before reload; an unchanged healthy rerun does not reload Caddy. Service settings are
reread on every apply. Run only one operator apply against an edge at a time.

Failed validation leaves the previous Caddyfile intact. Activation or health failure fails the play;
there is no automatic rollback of packages, files, services or other host state. Correct the input
or use the previous reviewed checkout and inventory and reapply; rebuild the disposable edge if necessary. Package
downgrades are not automatic. Do not direct production traffic to an edge that failed qualification.
No ownership marker, deployment lock, snapshot journal or custom recovery command is created.

Health probes verify TLS with the configured hostname resolved directly to this edge's loopback
listener, then require `/rails`, `/v1/models` and `/fund/` to return 200 and `/healthz` to return 404.
They use no customer token and make no purchase or inference request. These basic checks do not prove
UI artifact integrity, full route/error behavior, streaming/cancellation, firewall isolation, private
ingress correctness or a safe public cutover. Existing application-release health and rollback remain
colocated; qualify the edge-to-application path and ordered release/recovery steps separately.

## Source checks

With Caddy 2.11.4 on the controller's PATH:

```sh
ansible-playbook -i localhost, infra/ansible/tests/render.yml
ansible-playbook -i infra/ansible/inventory.example.yml infra/ansible/configure.yml --syntax-check
ansible-inventory -i infra/ansible/inventory.example.yml --list
```

The localhost test renders with the actual Ansible template module, validates with Caddy, requires an
unchanged second render, and compares adapted JSON against the canonical policy with equivalent
native Caddy variables. It starts no service and removes its temporary files. The existing Caddy
runtime suite remains responsible for the route, body-limit, header, caching and error contracts.

References: [official Caddy packages](https://caddyserver.com/docs/install#debian-ubuntu-raspbian),
[Ansible template validation](https://docs.ansible.com/projects/ansible/latest/collections/ansible/builtin/template_module.html),
[systemd service management](https://docs.ansible.com/projects/ansible/latest/collections/ansible/builtin/systemd_service_module.html).
