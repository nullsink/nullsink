# Application private ingress

The preparation play renders three **controller-local candidate files**. The separate
`configure-app-ingress.yml` applies the policy to an application host that already has the
existing infrastructure ownership marker. Neither play creates that marker; the first
handover uses a separately reviewed, locked operator procedure.

The intended listener is HTTP on the application's `wg-edge` IPv4 address, port **8082**.
WireGuard protects the inter-host traffic. Caddy binds that address explicitly and checks
the immediate peer address before routing any request; forwarded headers cannot grant access.
Only the existing public API routes are served, with the same body limits, headers and error
responses. Static pages, health and admin routes are absent from this tunnel listener.

Select `nullsink_origin_mode` explicitly on the application inventory host:

- `transitional` retains its existing public site and public TCP 80/443 permission for migration.
- `private` replaces that site with HTTP bound to **127.0.0.1:8083**, and removes public TCP 80/443
  permission for both IP families. The loopback site retains the same website/API/error policy for
  local release checks without public certificates. The signed website copy remains on the app.

Preparation reads the selected host's inventory mode; apply uses the same host variable. An explicit
extra-var can override either invocation. There is no default mode: a missing/invalid value fails
before configuration writes. Public DNS/certificate handover and API renaming are separate work.

The API handlers and error responses are ordinary Caddy snippets in the existing canonical
`core/deploy/Caddyfile`. Public edge, colocated deployment and private listener import the
same policy; no second API route configuration is maintained.

## Preparing candidates

First verify the intended mode, retained monitoring domain and current Caddy listeners/webroot.
Transitional preparation supports an existing hostname (or `localhost`); private mode has no public
Caddy hostname. Both use `/var/www/nullsink/current-web`; stop if the host uses a different webroot. Use the already qualified private WireGuard inventory, including an
explicit `nullsink_origin_mode: transitional` or `private` on the selected app host. Keep the public
monitoring domain even in private mode; it is separate from the application's local release probe.

```sh
ansible-playbook -i /private/operator/hosts.yml infra/ansible/prepare-app-ingress.yml \
  -e nullsink_origin_host=app_test \
  -e nullsink_domain=existing-origin.example.invalid \
  -e nullsink_candidate_dir=/private/operator/candidates
```

This renders `Caddyfile` and `nftables.conf`, prepares `caddy-wg-edge.conf` for systemd,
validates Caddy locally, and does not connect
to inventory hosts. It uses the pinned controller Ansible and Caddy versions. Repeat rendering
should report zero changes. Linux `nft --check` and packet behavior are not validated on macOS.

The firewall candidate atomically replaces only `inet filter`. `add table` permits loading
on an empty boot ruleset; deleting and recreating the table avoids accumulating rules on
reapply. Any existing contents of this table must be reviewed before replacement. Other tables
are preserved; overlapping filtering from another owner would require separate review.

Existing established/related traffic remains accepted. New `wg-edge` traffic permits only
ICMP and TCP/8082 from the expected peer to the application's tunnel address. Other new
traffic on that interface is dropped before the general SSH/public-web rules. This closes
new edge-to-app connections to SSH and public Caddy ports while retaining management access
through the public address, existing `wg0` policy, and app-initiated WireGuard keepalives.
Application keepalive must be **25 seconds**; preparation and apply reject other values because
this firewall does not admit new inbound WireGuard handshakes after the reply state expires.
It does not terminate already-established sessions. Private mode removes the general web accept rule;
transitional mode retains it. Drain existing connections and qualify direct IPv4/IPv6 denial during the
reviewed cutover. This template alone does not qualify that operation.

The Caddy drop-in starts `wg-edge` before Caddy attempts to bind its private address.
`Wants` supplies startup ordering without stopping the existing public Caddy service when
an operator stops WireGuard. A missing tunnel address can still prevent a fresh Caddy start;
boot and tunnel recovery behavior require staging qualification.

## First transitional ownership handover

Before the first ownership handover, review the exact staging plan and recovery commands:

1. Verify compatible installed release tools, marker state, current configuration hashes,
   running public Caddy settings, free TCP/8082, complete firewall and management access.
2. Stage and hash the candidates on the application host; validate them with the installed
   Caddy and `nft --check`. Save the original files and active firewall for recovery.
3. Exclude application deployments throughout the one-time handover using the existing
   deployment lock. Publish the existing `ansible-v1` ownership marker before infrastructure
   writes, so setup/deploy/rollback cannot overwrite the new Caddy/firewall policy. Do not
   create an additional ownership system. Keep that marker if an apply fails.
4. Apply the restricted firewall before exposing the private listener, with an operator
   recovery path prepared. Install the Caddy network-ordering drop-in and reread systemd
   units. Reload validated Caddy without changing application services,
   release assets, databases or WireGuard keys. The first transitional handover preserves the public site.
5. Verify fresh public SSH, application health and `wg0`; from the edge verify intended API
   access and denials for SSH, public Caddy, raw backends and private non-API routes. Confirm
   the private port is unavailable on public IPv4/IPv6. Then qualify unchanged reapply and
   the actual two-hop edge path, streaming/cancellation and recovery separately.

## Routine apply after ownership handover

```sh
ansible-playbook -i /private/operator/hosts.yml infra/ansible/configure-app-ingress.yml \
  --limit app_test -e nullsink_domain=existing-origin.example.invalid
```

Use the actual retained public hostname (`localhost` is supported). The play refuses an absent,
symlinked, non-root-owned or malformed marker and checks the existing private interface before
writes. It also requires the existing monitor file to be a root-owned regular file with mode 0400 or
0600. Check mode is prerequisite inspection only; it does not predict or qualify activation.

Private mode additionally probes the installed `/opt/nullsink/deploy/lib.sh` against a synthetic
monitor file and fake curl before networking changes. This makes no network request and rejects
helpers that ignore the persisted local-probe setting. Install compatible **signed** release tooling
before switching modes; the behavior probe does not authenticate its provenance.

After confirming Caddy's active policy, Ansible sets only
`EDGE_HEALTH_BASE_URL=http://127.0.0.1:8083` in `/etc/nullsink-monitor.env` for private mode; explicitly
selecting transitional removes that assignment. Other settings and permissions are preserved and
secret-bearing task output/diffs are suppressed. Include this file in the private recovery snapshot.
`edge_fetch` preserves an explicit environment override, otherwise reads that assignment as data,
then falls back to the existing TLS-to-loopback check when the key is absent. A present but blank or
invalid file value fails; it cannot select a remote website. Private-loopback requests bypass HTTP proxies; explicit remote overrides retain ordinary proxy handling.
An absent key does not identify private mode: the legacy TLS fallback will fail locally once the
public listener is removed. No second host-state marker is introduced.

The play validates and installs the firewall, atomically replaces its owned `inet filter`, then
installs the validated Caddy configuration and startup-ordering drop-in. Caddy validation uses
private temporary HOME/XDG storage that is removed afterward. Installed files are
root-owned mode 0644, unlike private preparation files. Other Caddy drop-ins remain in place. It compares
adapted desired Caddy JSON with the running admin configuration and reloads only on a difference,
including after an interrupted earlier apply that already wrote the file. It confirms policy equality
at the end. Actual request/network tests still belong to the handover/release qualification.

Every real apply deliberately reloads the firewall table and reports that change, even when policy
already matches. This makes interrupted firewall activation recoverable without a custom parser or
stored-state registry. An unchanged Caddy policy is not reloaded. One operator runs one apply at a
time and excludes application deployments during the operation; Ansible does not hold a remote lock
across its independent SSH tasks. For every ingress apply, keep the existing deployment lock held in a
separate operator shell through final preflight, apply, verification and any recovery.

Before each mode change, retain fresh copies of the current Caddyfile, affected drop-ins, root-only
monitor file, saved firewall and a validated atomic `inet filter` replacement of current active rules. Keep a provider console and a
fresh public SSH connection available. A bounded systemd recovery timer can invoke that reviewed
one-time restore procedure if connectivity is lost; it does not replace operator recovery checks.
Restore the exact current-state snapshot, including monitor settings and saved/active firewall;
remove a drop-in only if that invocation introduced it. An old public-only snapshot is not suitable
recovery for a private host. Stop the timer and inspect any running recovery before restoring manually.
Attempt network recovery even if Caddy recovery fails. Keep `ansible-v1` after failure; never remove it to make old setup/deploy commands run.

Do not load a bare `nft list ruleset` dump over existing rules: it can append rules. Restore only the
owned table using the same add/delete/recreate batch pattern, preserving unrelated tables. For a
console lockout, restore management firewall access first, then complete Caddy recovery. The original
public-only Caddy config can start without the private interface; both new ingress modes require it.

Before the first private-mode switch, verify TCP 8083 is free; routine private applies retain the
already-qualified Caddy listener. Verify a fresh backup, console/sudo access, exact candidate validation,
public edge health, loopback release checks and edge-only 8082 access. Qualify unchanged apply, reboot
and an actual signed application upgrade/recovery pair. After **each** direction, exercise the installed
helper in a fresh invocation: a downgrade launcher can keep its newer in-memory functions while leaving
older tools on disk. Releases that ignore the persisted probe key are not qualified private-mode
recovery targets. Preserve signed compatible recovery tooling; do not change the financial stores.

The routine play does not own the one-time recovery snapshot/timer or rotate tunnel keys, change
application releases/stores, configure an edge or qualify a production cutover.

Source checks:

```sh
python infra/ansible/tests/app-ingress.py
python infra/ansible/tests/app-ingress-apply.py
bun test core/test/deploy-client-site.test.ts core/test/deploy-split-wiring.test.ts
(cd core && bun run scripts/test-caddy-edge.ts)
```

The ingress runtime tests remap listener/peer/backend addresses to local fixtures. They verify
the real rendered Caddy handlers, peer rejection including forged forwarded headers, API-only
routing, header stripping, cache policy, a body limit and an outage response. They do not exercise
WireGuard, Linux packet filtering, staging service integration or a full two-hop stream. They also check
both modes/rerenders, loopback website/API behavior without public TLS, early input refusals, native
monitor assignment preservation and installed-probe compatibility. Linux public IPv4/IPv6 denial and
the signed live recovery pair remain staging gates.

References: [Caddy bind](https://caddyserver.com/docs/caddyfile/directives/bind),
[nftables table operations](https://netfilter.org/projects/nftables/manpage.html),
[atomic nftables replacement](https://wiki.nftables.org/wiki-nftables/index.php/Atomic_rule_replacement).
