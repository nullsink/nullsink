# Adopting an existing edge tunnel

`adopt-wireguard.yml` puts an already working `wg-edge` tunnel under ordinary Ansible
configuration management. It preserves the existing private key and does not restart the
interface. This is an adoption step, not a fresh-host provisioning playbook. It neither
changes `wg0`, firewall rules or Caddy, nor restricts the services accessible through the tunnel.

The supported profile is deliberately small: one peer, private IPv4 `/32` addresses,
UDP 51820 and a numeric IPv4 endpoint. Application hosts require persistent keepalive **25**
seconds: their firewall relies on application-originated traffic to keep peer replies reachable
after idle. Edge hosts may use zero (disabled). Adoption, ingress preparation and ingress apply
reject other application values before changing files. The interface must already be active
with the requested address and peer route. Keys and existing live identities must match the
pinned public keys. Extra peers, a preshared key, hooks,
`SaveConfig`, DNS or policy-routing settings require separate review; the play refuses
to silently remove them. Keep inventory outside source control; see
[wireguard.example.yml](wireguard.example.yml).

## Preview and apply

Use the pinned controller environment described in [README.md](README.md), SSH access
over each host's public management address, and a reviewed checkout. Confirm console
access and keep an independent SSH session available. Run one operator apply at a time.

```sh
ansible-playbook -i /private/operator/hosts.yml infra/ansible/adopt-wireguard.yml --check

# Adopt one host, review the result and tunnel reachability, then adopt the other.
ansible-playbook -i /private/operator/hosts.yml infra/ansible/adopt-wireguard.yml --limit edge_test
ansible-playbook -i /private/operator/hosts.yml infra/ansible/adopt-wireguard.yml --limit app_test
```

Check mode runs the read-only preflight commands, predicts file/service changes and reports
whether live peer settings match inventory. It does not apply peer updates or prove the result
of a real apply. Secret tasks suppress logging and diffs, including when `--diff` is supplied.

The first apply may normalize the saved file and add its managed comment. That alone does
not trigger a live peer update. If runtime settings differ, the handler runs `wg-quick strip`
followed by `wg syncconf` using standard input; failure of the first command prevents the
second. This reconciles peer settings without bringing the interface down. The play then
checks the public runtime fields and pings the peer. A second unchanged apply should report
zero changes. An interruption after saving a file is detected by the runtime comparison on
the next apply, even when the file is already correct.

## Secrets and recovery

Existing `/etc/wireguard` must be root-owned mode 0700, and `wg-edge.key` and `wg-edge.conf`
root-owned mode 0600. The play reads the key over SSH into the trusted controller's memory
to render the configuration. Ansible can also use protected temporary files during rendering
and transfer; the key is not confined to the remote host throughout execution. Do not enable
custom callbacks or debugging that capture task variables. Private keys do not belong in
inventory, source control or transcripts. No key is generated or rotated by this play.

For a separately reviewed migration or recovery procedure on an AppArmor-confined host, keep
configuration candidates read by `wg-quick` or `wg` under `/etc/wireguard`, for example
`/etc/wireguard/.recovery/<operation>/wg-edge.conf`. Use root-owned mode-0700 directories and
mode-0600 files. The Ubuntu profiles can deny reading candidates under `/root` even when the
command runs as root; moving protected copies into the permitted directory avoids changing
AppArmor policy. Preserve a valid interface-name basename such as `wg-edge.conf` for
`wg-quick strip`, and remove temporary copies once the recovery window closes. The adoption
play already uses the standard `/etc/wireguard/wg-edge.conf` path.

Ansible saves a mode-preserving backup when it replaces the configuration and reports its
path. There is no automatic rollback of files or runtime. If an apply fails, keep the public
SSH connection and inspect the error; do not reboot or restart the tunnel as a first response.
Correct the inventory and reapply when the preconditions still hold. If the saved file needs
restoring, use the reported backup on that host, preserve root:root/0600, and have an operator
review the live peer changes before syncing it. Do not print the configuration or stripped
output: both contain the private key. Do not run `syncconf` with empty or failed strip output.

Source checks:

```sh
ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/adopt-wireguard.yml --syntax-check
python infra/ansible/tests/wireguard.py
```

The local tests exercise the real Ansible guards and template with synthetic keys, check
repeat rendering and private file permissions, and reject unsupported or injected settings.
They do not exercise the kernel, service enablement, packet filtering or reboot recovery;
those need separate staging qualification. Fresh-host bootstrap and firewall/Caddy ownership
remain separate integration work.

References: [WireGuard quick configuration and sync](https://man7.org/linux/man-pages/man8/wg-quick.8.html),
[Ansible templates](https://docs.ansible.com/projects/ansible/latest/collections/ansible/builtin/template_module.html).
