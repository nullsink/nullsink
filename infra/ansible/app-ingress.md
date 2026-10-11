# Application private ingress

The preparation play renders three **controller-local candidate files**. The separate
`configure-app-ingress.yml` applies the policy to an application host that already has the
existing infrastructure ownership marker. Neither play creates that marker; the first
handover uses a separately reviewed, locked operator procedure.

The intended listener is HTTP on the application's `wg-edge` IPv4 address, port **8082**.
WireGuard protects the inter-host traffic. Caddy binds that address explicitly and checks
the immediate peer address before routing any request; forwarded headers cannot grant access.
Only the existing public API routes are served, with the same body limits, headers and error
responses. Static pages, health and admin routes are absent. The current public application
site remains during this staging transition. API renaming is separate work.

The API handlers and error responses are ordinary Caddy snippets in the existing canonical
`core/deploy/Caddyfile`. Public edge, colocated deployment and private listener import the
same policy; no second API route configuration is maintained.

## Preparing candidates

First verify the running application Caddy's public hostname and webroot. This preparation
supports a hostname (or `localhost`) and `/var/www/nullsink/current-web`; stop if the existing
host uses something different. Use the already qualified private WireGuard inventory.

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
It does not terminate already-established sessions or implement production origin isolation.

The Caddy drop-in starts `wg-edge` before Caddy attempts to bind its private address.
`Wants` supplies startup ordering without stopping the existing public Caddy service when
an operator stops WireGuard. A missing tunnel address can still prevent a fresh Caddy start;
boot and tunnel recovery behavior require staging qualification.

## Live handover boundary

Before any apply, review the exact staging plan and recovery commands:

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
   release assets, databases or WireGuard keys. Preserve the current public site.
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
writes. Check mode is prerequisite inspection only; it does not predict or qualify activation.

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
across its independent SSH tasks. In the first handover, keep the existing deployment lock held in a
separate operator shell through apply, verification and any recovery.

Before that first apply, retain the current Caddyfile, affected drop-ins, saved firewall and a validated
atomic `inet filter` replacement containing the original active rules. Keep a provider console and a
fresh public SSH connection available. A bounded systemd recovery timer can invoke that reviewed
one-time restore procedure if connectivity is lost; it does not replace operator recovery checks.
Restore the old public-only Caddy configuration and remove only the newly introduced network drop-in,
then restore both saved and active firewall policy. Attempt network recovery even if Caddy recovery
fails. Keep `ansible-v1` after failure; never remove it to make old setup/deploy commands run.

Do not load a bare `nft list ruleset` dump over existing rules: it can append rules. Restore only the
owned table using the same add/delete/recreate batch pattern, preserving unrelated tables. For a
console lockout, restore management firewall access first, then complete Caddy recovery. The original
public-only Caddy config can start without the private interface; the new private config cannot.

The routine play does not own the one-time recovery snapshot/timer or rotate tunnel keys, change
application releases/stores, configure an edge or qualify a production cutover.

Source checks:

```sh
python infra/ansible/tests/app-ingress.py
python infra/ansible/tests/app-ingress-apply.py
bun test core/test/deploy-split-wiring.test.ts
(cd core && bun run scripts/test-caddy-edge.ts)
```

The ingress runtime tests remap listener/peer/backend addresses to local fixtures. They verify
the real rendered Caddy handlers, peer rejection including forged forwarded headers, API-only
routing, header stripping, cache policy, a body limit and an outage response. They do not exercise
WireGuard, Linux packet filtering, staging service integration or a full two-hop stream.

References: [Caddy bind](https://caddyserver.com/docs/caddyfile/directives/bind),
[nftables table operations](https://netfilter.org/projects/nftables/manpage.html),
[atomic nftables replacement](https://wiki.nftables.org/wiki-nftables/index.php/Atomic_rule_replacement).
