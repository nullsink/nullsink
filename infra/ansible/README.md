# Ansible edge configuration

This playbook configures Caddy on a **new disposable Ubuntu 26.04 edge host**. It uses ordinary
Ansible modules over SSH; systemd continues to run Caddy and the existing application services.
It does not adopt or change the application host. Real inventory and private-network details stay
outside source control.

An existing dedicated `wg-edge` tunnel can be adopted separately using
[the WireGuard adoption playbook](wireguard-adoption.md). It preserves existing keys and
does not configure firewall policy or private application listeners.

An already qualified edge firewall can then be adopted with the separate
[edge firewall playbook](edge-firewall.md). It preserves the existing single-peer policy, opens
public TCP 80/443 and owns only the `inet nullsink_filter` table. Review the first-apply/recovery
plan before use; the Caddy play below does not change firewall rules.

[Application ingress preparation](app-ingress.md) renders local candidates for the next
restricted listener and firewall. It does not perform the application-host ownership handover.

This is the Caddy source slice of M2, not a qualified separate-edge deployment. Before applying it,
prepare the host's SSH/sudo access and Python, install a verified UI at
`/var/www/nullsink/current-web` (including `/fund/index.html` and `/404.html`), and qualify the two
private IPv4 ingress endpoints. Set a test hostname whose DNS reaches this edge and permit ACME/TLS
on ports 80/443. VPS provisioning, UI distribution, fresh WireGuard setup, firewall policy, app-side private
listeners remain M2 integration work. Public cutover is M3. The application's current loopback
listeners are not reachable merely because a WireGuard link exists.

For the existing tunnel and application host, use the separate
[WireGuard adoption guide](wireguard-adoption.md) and
[application ingress guide](app-ingress.md). The latter includes controller preparation and native
routine apply after a controlled ownership handover. The commands below remain the edge-only play.

## Routine use

Use Python 3.12–3.14 and a private controller environment:

```sh
python3 -m venv ~/.local/share/nullsink/ansible-venv
source ~/.local/share/nullsink/ansible-venv/bin/activate
pip install -r infra/ansible/requirements.txt
```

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
colocated; they need separate M2 integration before changing that topology.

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
