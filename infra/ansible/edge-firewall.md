# Existing edge firewall

`configure-edge-firewall.yml` adopts the qualified single-peer edge policy and opens TCP 80/443
on the explicit public interface. It uses the existing WireGuard inventory plus
`nullsink_public_interface` (for example `ens3`; inspect the host rather than assuming its name).
It requires an existing active `wg-edge`, installed nftables/systemd and working management access.
It does not install Caddy, set an application ownership marker or change WireGuard keys/configuration.

The play refuses application-host paths, invalid inputs, a missing/down public interface, an unexpected
private address and active UFW. Check mode performs these prerequisite checks only. It does not
validate Linux firewall syntax or predict the live change.

Before first apply, compare the whole active ruleset and saved `/etc/nftables.conf` to the rendered
candidate. This policy replaces the contents of **inet nullsink_filter**, not an arbitrary existing
firewall. Review other tables/managers separately; this play neither deletes nor reconciles them.
The saved file is infrastructure-owned after adoption. Other tools must not overwrite it.

Preserved rules allow SSH, established replies, ICMP/ICMPv6, DHCP, peer WireGuard packets and tunnel
ping. Other new tunnel connections remain blocked; forwarding remains blocked. The web rule applies
to the selected public interface on both IP families. DNS/AAAA publication is a separate decision.
UDP 443 (HTTP/3) is not opened by this TCP-only policy.

Before changing the host, keep the provider console available, exclude concurrent firewall applies,
save the previous file and active table, and prepare a reviewed, bounded recovery procedure.
Use a pinned checkout and private inventory; first render/syntax-check the candidate on Linux and
review the exact change. Syntax validation alone does not prove management or application access.

```sh
# Prerequisite inspection; no firewall activation.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/configure-edge-firewall.yml \
  --limit edge_test --check

# Apply only after the first-apply and recovery plan is ready.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/configure-edge-firewall.yml \
  --limit edge_test
```

The native template module checks the candidate with `nft --check`, saves a backup when replacing
the file, and installs root:root mode 0644. The next task applies an atomic add/delete/recreate batch
for the owned table. The firewall task deliberately runs on every apply and reports one change even
when the policy is identical, so an earlier interrupted activation can be repaired by reapplying.
The service is enabled/started without a restart; routine policy changes use `nft --file` directly.

Verify fresh SSH, the tunnel/API path and denied tunnel ports before ending the recovery window.
Then run the existing Caddy configuration play, qualify public TLS/UI/API, and check unchanged rerun
and startup behavior. Opening ports does not start a web server or prove HTTPS works.

For recovery, restore the saved file and atomically replace the owned table with its previous rules.
Do not append a bare ruleset dump or flush unrelated tables. The play has no automatic rollback;
failed syntax validation preserves the prior saved file, while failures after installation require
the reviewed operator recovery or a corrected reapply.

Controller-only checks (no live inventory or firewall changes):

```sh
ansible-playbook -i localhost, -c local infra/ansible/tests/render.yml
python infra/ansible/tests/edge-firewall.py
```

The guard cases exercise actual playbook conditions with local fixtures. Rendering and guard checks
do not replace Linux `nft --check`, allowed/denied network probes or recovery/startup qualification.
