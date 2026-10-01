# Host configuration ownership

This release adds the guard needed for a later Ansible handover. It does not install Ansible roles,
adopt a host, or implement a separate edge/private-ingress deployment.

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

## Future adoption transaction

The infrastructure handover must hold the same exclusive `/run/lock/nullsink-deploy.lock` as setup and
application deployment. If a test overrides the lock path, every participant must use that same path.
Record the prior configuration and recovery procedure, then write the ownership marker **before the
first infrastructure-owned configuration change**. Retain the marker if adoption is interrupted or
fails: the infrastructure owner must repair or restore its configuration while old writers stay fenced.

Adoption must cover Caddy configuration, drop-ins and service state together, validate candidates before
activation, and test interruption and recovery. Do not deploy an independent writer and rely on a later
Ansible run to undo release changes. The adoption transaction and its real-host acceptance are separate
work; writing the marker alone does not perform or qualify them.

Current release health checks still exercise the existing colocated request path. Separate edge assets,
private ingress, route/header behavior and multi-host health checks need their own implementation and
qualification before a topology change.
