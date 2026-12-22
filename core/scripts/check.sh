#!/usr/bin/env bash
# Run the same suites locally and on the hosted Linux runners.
set -euo pipefail
cd "$(dirname "$0")/../.."

if (( $# == 0 )); then
  set -- app browser go ops
fi
for suite in "$@"; do
  echo ">>> check $suite"
  case "$suite" in
    app)
      bun --filter './core' typecheck
      bun run test
      bun --filter './core' build
      bun run build:nsk
      ;;
    browser)
      # Always exercise a new local preview, even in a deploy operator's shell.
      SITE_E2E_BASE_URL="" SITE_E2E_DEPLOYMENT=0 CI=1 bun run test:e2e
      ;;
    go)
      (cd examples/sealed-tinfoil && GOTOOLCHAIN=local go test -mod=readonly -count=1 ./...)
      ;;
    ops)
      bun run lint
      ansible-playbook -i infra/ansible/inventory.example.yml infra/ansible/configure.yml --syntax-check
      ansible-inventory -i infra/ansible/inventory.example.yml --list > /dev/null
      ansible-playbook -i localhost, -c local infra/ansible/tests/render.yml
      ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/adopt-wireguard.yml --syntax-check
      ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/configure-edge-firewall.yml --syntax-check
      python3 infra/ansible/tests/edge-firewall.py
      python3 infra/ansible/tests/wireguard.py
      ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/prepare-app-ingress.yml --syntax-check
      python3 infra/ansible/tests/app-ingress.py
      ansible-playbook -i infra/ansible/wireguard.example.yml infra/ansible/configure-app-ingress.yml --syntax-check
      python3 infra/ansible/tests/app-ingress-apply.py
      python3 -m unittest discover -s infra/ansible/tests -p test_web_release.py -v
      ;;
    *)
      echo "Usage: bun run check [app|browser|go|ops] ..." >&2
      exit 2
      ;;
  esac
done
