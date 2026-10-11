# Host configuration ownership

Release tools enforce the ownership boundary below. The [Ansible playbook](../../infra/ansible/README.md)
configures a separate edge and refuses application-host adoption. Origin handover remains a controlled operator migration; the separate
[application ingress play](../../infra/ansible/app-ingress.md) requires its existing ownership marker.
Application releases do not run Ansible or adopt hosts automatically.

The default ownership marker is `/etc/nullsink-host-config-owner`. Its absence keeps the legacy
release-owned configuration path. An exact `ansible-v1` line marks infrastructure ownership;
an invalid existing marker makes the operation refuse. This marker records ownership, not readiness.
Do not remove it to bypass a failed handover or permit an old deployment command.

Application binaries, units, static assets and activation remain with the release transaction.
On a managed host, Caddy configuration, its domain/drain drop-ins and enabled/active state, plus the
host firewall, belong to the infrastructure owner. Broad `setup.sh` refuses before changing packages or host configuration.
Release activation and rollback must preserve the adopted Caddy state.

## Prepare before adoption

1. While the host still uses its legacy topology, install a verified **complete release** whose deploy
   tree contains `host-config-contract` with exactly `ansible-v1` followed by a newline. The contract is
   a capability check, not a numerical version floor or a substitute for artifact verification.
2. Let that deployment command finish and exit. Installing new scripts does not replace an old launcher
   or library already executing in memory. Any subsequent adoption must use the compatible installed
   tooling; do not create the ownership marker during the first upgrade command.
3. Check the installed tool tree and the intended target/rollback releases for the same capability.
   Managed deployments reject incompatible target trees and retained rollback trees before activation.
   The updated legacy release bootstrap also requires the downloaded contract before executing the child deployer.

## Controlled origin handover

Finish running setup/deploy commands and prevent overlapping application deployments for the migration.
The existing `/run/lock/nullsink-deploy.lock` protects release/setup operations; Ansible's host ordering
alone does not exclude an independently started deployment. The migration procedure must establish
that exclusion before changing ownership. It is separate from routine fresh-edge configuration.

Record the previous configuration and a tested operator recovery procedure, then write the ownership
marker **before the first infrastructure-owned configuration change**. Retain the marker if the
handover is interrupted or fails: infrastructure recovery must keep the old writers fenced.

Transfer Caddy configuration, drop-ins, service behavior and firewall responsibility explicitly.
Validate candidates before activation and check the intended request path afterward. A failed run may
require reapplying the previous configuration; no automatic multi-file rollback is implied. Writing the
marker alone does not perform or qualify the migration.

Release health checks exercise the application's local Caddy path. The native
[application ingress modes](../../infra/ansible/app-ingress.md) support transitional public TLS and
private loopback HTTP checks alongside restricted WireGuard API ingress. Private mode requires
compatible signed deployment tools, including the actual recovery pair. Qualify the live listener,
firewall, release/recovery and separate edge website paths before changing topology.
