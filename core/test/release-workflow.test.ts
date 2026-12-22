import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const titleScript = fileURLToPath(new URL("../../.gitlab/scripts/check-merge-request-title.sh", import.meta.url));
const releaseWorkflow = fileURLToPath(new URL("../../.gitlab-ci.yml", import.meta.url));
const releasePreparer = fileURLToPath(new URL("../../.gitlab/scripts/prepare-release.ts", import.meta.url));
const releasePublisher = fileURLToPath(new URL("../../.gitlab/scripts/publish-release.ts", import.meta.url));
const branchPush = fileURLToPath(new URL("../../.gitlab/scripts/push-merge-request.sh", import.meta.url));
const rootPackage = fileURLToPath(new URL("../../package.json", import.meta.url));
const sitePackage = fileURLToPath(new URL("../../site/package.json", import.meta.url));
const gitLabBootstrap = fileURLToPath(new URL("../deploy/bootstrap-gitlab-release.sh", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const siteRoot = fileURLToPath(new URL("../../site", import.meta.url));

const canonicalSiteDocuments = [
  "dist/index.html",
  "dist/fund/index.html",
  "dist/models/index.html",
  "dist/api/index.html",
  "dist/guides/index.html",
  "dist/privacy/index.html",
  "dist/terms/index.html",
  "dist/404.html",
] as const;

const canonicalBrandAssets = [
  "dist/favicon.ico",
  "dist/favicon.svg",
  "dist/apple-touch-icon.png",
  "dist/og.png",
] as const;

function checkTitle(title: string) {
  return Bun.spawnSync(["bash", titleScript, title], { stdout: "pipe", stderr: "pipe" });
}

describe("GitLab merge request title gate", () => {
  test.each(["fix: close the race", "feat(proxy): add a route", "refactor(core)!: change the wire format", "Draft: feat(lightning): support invoices"])(
    "accepts Conventional Commit title %s",
    (title) => {
      const result = checkTitle(title);
      expect(result.exitCode).toBe(0);
    },
  );

  test.each(["", "close the race", "Fix: wrong case", "fix(scope) missing colon", "Draft: invalid subject", "Draft: "])("rejects invalid title %p", (title) => {
    const result = checkTitle(title);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("invalid merge request title");
  });
});

describe("GitLab release pipeline", () => {
  test("prepares a release MR and publishes its merge without a personal token", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain('version="$(bun .gitlab/scripts/prepare-release.ts)"');
    expect(workflow).toContain('bash .gitlab/scripts/push-merge-request.sh "release/main" "chore(main): release v${version}"');
    expect(workflow).toContain('bun .gitlab/scripts/publish-release.ts "$TAG"');
    expect(workflow).toContain("CI_JOB_TOKEN");
    expect(workflow).not.toContain("GITLAB_AUTOMATION_TOKEN");
  });

  test("exposes scheduled maintenance as a typed pipeline input", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("schedule_task:");
    expect(workflow).toContain("$[[ inputs.schedule_task ]]");
    expect(workflow).not.toContain("SCHEDULE_TASK");
  });

  test("keeps deploy-test tools for the full suite and focused pricing checks for sync", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("apt-get install -y --no-install-recommends openssh-client python3 sqlite3");

    const syncPricesStart = workflow.indexOf("\nsync-prices:\n");
    const syncPricesEnd = workflow.indexOf("\ncheck-pins:\n", syncPricesStart);
    expect(syncPricesStart).toBeGreaterThan(-1);
    expect(syncPricesEnd).toBeGreaterThan(syncPricesStart);
    const syncPricesJob = workflow.slice(syncPricesStart, syncPricesEnd);
    expect(syncPricesJob).not.toContain("openssh-client python3 sqlite3");
    expect(syncPricesJob).toContain('"bot/sync-prices" "chore(pricing): sync prices from models.dev"');
    expect(syncPricesJob).toContain("core/test/pricing.property.test.ts");
    expect(syncPricesJob).toContain("site/tests/models-contract.test.ts");
    expect(syncPricesJob).toContain("cd ../site");
    expect(syncPricesJob).toContain("site/src/data/models.json");
    expect(syncPricesJob).not.toContain("client/src/models.json");
  });

  test("runs the built canonical site through the Chromium browser gate", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const e2eStart = workflow.indexOf("\ne2e:\n");
    const e2eEnd = workflow.indexOf("\nlint:\n", e2eStart);

    expect(e2eStart).toBeGreaterThan(-1);
    expect(e2eEnd).toBeGreaterThan(e2eStart);
    const e2eJob = workflow.slice(e2eStart, e2eEnd);
    expect(e2eJob).toContain('PLAYWRIGHT_BROWSERS_PATH: "$CI_PROJECT_DIR/.cache/ms-playwright"');
    expect(e2eJob).toContain(".cache/ms-playwright");
    expect(e2eJob).toContain("bun run --cwd site playwright install --with-deps --only-shell chromium");
    expect(e2eJob).toContain("bun --filter './site' test:e2e");
    expect(e2eJob).toContain("site/playwright-report/");
    expect(e2eJob).toContain("site/test-results/");
  });

  test("serializes workspace tests and uses Bun consistently on Bun-only runners", () => {
    const rootScripts = JSON.parse(readFileSync(rootPackage, "utf8")).scripts as Record<string, string>;
    const siteScripts = JSON.parse(readFileSync(sitePackage, "utf8")).scripts as Record<string, string>;
    const workflow = readFileSync(releaseWorkflow, "utf8");

    expect(rootScripts.test).toBe("bun --filter './core' test && bun --filter './site' test");
    expect(siteScripts.test).toContain("bun test tests");
    expect(siteScripts.test).not.toContain("node --test");
    expect(workflow).toContain("- bun run test");
    expect(workflow).not.toContain("- bun --filter '*' test");
  });

  test("runs current CI for new and refreshed bot MRs without a persistent trigger token", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const push = readFileSync(branchPush, "utf8");
    expect(push).toContain("merge_request.create");
    expect(push).toContain('git ls-remote --exit-code "$push_url" "refs/heads/$branch"');
    expect(push).toContain('if [[ "$branch_existed" == true ]]');
    expect(workflow).toContain('$CI_PIPELINE_SOURCE == "pipeline"');
    expect(push).toContain('--form-string "token=$CI_JOB_TOKEN"');
    expect(push).toContain('"$CI_API_V4_URL/projects/$CI_PROJECT_ID/trigger/pipeline"');
    expect(push).not.toContain("PIPELINE_TRIGGER_TOKEN");
  });

  test("signs the checksum manifest with the GitLab OIDC identity", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    expect(workflow).toContain("SIGSTORE_ID_TOKEN:");
    expect(workflow).toContain("aud: sigstore");
    expect(workflow).toContain("cosign sign-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json");
    const verify = workflow.indexOf('bash core/deploy/verify-release.sh "$TAG" "$PWD"');
    expect(verify).toBeGreaterThan(workflow.indexOf("cosign sign-blob SHA256SUMS"));
    expect(verify).toBeLessThan(workflow.indexOf('bun .gitlab/scripts/publish-release.ts "$TAG"'));
    const verifiedAssets = workflow.slice(verify).split("\n")[0];
    for (const asset of [
      "nullsink-proxy-linux-x64", "nullsink-ledger-linux-x64", "nullsink-payments-linux-x64", "nsk-linux-x64",
      "deploy-${TAG}.tar.gz", "nullsink-node-box-${TAG}.tar.gz", "nullsink-ui-${TAG}.tar.gz",
      "bootstrap-gitlab-release.sh",
    ]) expect(verifiedAssets).toContain(asset);
  });

  test("builds and packages the canonical site instead of the retired client UI", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const releaseJob = workflow.slice(workflow.indexOf("\npublish-release:\n"));

    expect(releaseJob).toContain("bun --filter './site' build");
    expect(releaseJob).toContain(
      "tar --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' -czf \"nullsink-ui-${TAG}.tar.gz\" -C site dist",
    );
    expect(releaseJob).not.toContain("client/src/version.ts");
    expect(releaseJob).not.toContain("bun --filter './client' build");
    expect(releaseJob).not.toContain("-C client dist");
  });

  test("the release archive contains every canonical document and its hashed assets", () => {
    // Astro renames staged assets into outDir. Keep both paths on the checkout filesystem so
    // GitLab runners that mount /tmp separately cannot turn that rename into EXDEV.
    const temporaryRoot = mkdtempSync(join(siteRoot, ".release-test-"));
    const dist = join(temporaryRoot, "dist");
    const archive = join(temporaryRoot, "nullsink-ui-test.tar.gz");
    const astro = join(siteRoot, "node_modules", ".bin", "astro");

    try {
      const build = Bun.spawnSync([astro, "build", "--outDir", dist], {
        cwd: siteRoot,
        env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode, build.stderr.toString()).toBe(0);

      const guideDocuments = readdirSync(join(dist, "guides"), { recursive: true, encoding: "utf8" })
        .filter((file) => file !== "index.html" && file.endsWith("/index.html"))
        .map((file) => `dist/guides/${file}`);
      const documents = [...canonicalSiteDocuments, ...guideDocuments];

      const pack = Bun.spawnSync(
        ["tar", "--owner=0", "--group=0", "--numeric-owner", "-czf", archive, "-C", temporaryRoot, "dist"],
        { cwd: repositoryRoot, stdout: "pipe", stderr: "pipe" },
      );
      expect(pack.exitCode, pack.stderr.toString()).toBe(0);

      const list = Bun.spawnSync(["tar", "-tzf", archive], { stdout: "pipe", stderr: "pipe" });
      expect(list.exitCode, list.stderr.toString()).toBe(0);
      const entries = new Set(list.stdout.toString().trim().split("\n"));

      expect(entries.has("dist/.nullsink-site-contract-v1")).toBe(true);
      for (const document of documents) expect(entries.has(document), document).toBe(true);
      expect(entries.has("dist/.well-known/security.txt")).toBe(true);
      for (const asset of canonicalBrandAssets) expect(entries.has(asset), asset).toBe(true);

      const referencedAssets = new Set<string>();
      for (const document of documents) {
        const extract = Bun.spawnSync(["tar", "-xOf", archive, document], { stdout: "pipe", stderr: "pipe" });
        expect(extract.exitCode, extract.stderr.toString()).toBe(0);
        const html = extract.stdout.toString();
        for (const match of html.matchAll(/(?:href|src)="(\/_assets\/[^"?#]+)"/g)) {
          referencedAssets.add(match[1]);
        }
        for (const match of html.matchAll(/\bsrcset="([^"]+)"/g)) {
          for (const candidate of match[1].split(",")) {
            const asset = candidate.trim().split(/\s+/)[0];
            expect(asset).toMatch(/^\/_assets\//);
            referencedAssets.add(asset);
          }
        }
        for (const match of html.matchAll(/<meta\b[^>]*(?:property|name)="(?:og|twitter):image"[^>]*content="([^"]+)"/g)) {
          const image = new URL(match[1]);
          expect(image.origin).toBe("https://nullsink.is");
          if (image.pathname.startsWith("/_assets/")) referencedAssets.add(image.pathname);
        }
      }

      expect(referencedAssets.size).toBeGreaterThan(0);
      for (const asset of referencedAssets) {
        if (/\.(?:css|js)$/.test(asset)) {
          expect(asset).toMatch(/^\/_assets\/.+\.[A-Za-z0-9_-]{6,}\.(?:css|js)$/);
        } else {
          // Astro's image transform hash uses a variable-length alphabetic representation.
          expect(asset).toMatch(/^\/_assets\/.+(?:\.[A-Za-z0-9_-]{6,}|_[A-Za-z0-9]+)\.(?:avif|gif|jpe?g|png|svg|webp)$/);
        }
        expect(entries.has(`dist${asset}`), asset).toBe(true);
      }
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }, 60_000);

  test("keeps dependency and chore entries under Maintenance", () => {
    const preparer = readFileSync(releasePreparer, "utf8");
    expect(preparer).toContain('[["deps", "chore"], "Maintenance"]');
    expect(preparer).not.toContain("client/package.json");
    expect(readFileSync(branchPush, "utf8")).not.toContain("client/package.json");
  });

  test("publishes durable direct links for every package asset", () => {
    const publisher = readFileSync(releasePublisher, "utf8");
    expect(publisher).toContain('direct_asset_path: `/${asset}`');
    expect(publisher).toContain('link_type: "package"');
  });

  test("publishes and authenticates the bridge with trusted sibling verification before extraction", () => {
    const workflow = readFileSync(releaseWorkflow, "utf8");
    const publisher = readFileSync(releasePublisher, "utf8");
    const bootstrap = readFileSync(gitLabBootstrap, "utf8");
    expect(workflow).toContain('bootstrap-gitlab-release.sh > SHA256SUMS');
    expect(publisher).toContain('"bootstrap-gitlab-release.sh"');
    expect(publisher).not.toContain('"verify-release.sh"');
    const boundary = bootstrap.indexOf('bash "$script_dir/verify-release.sh" --source "$tag")" = gitlab');
    expect(boundary).toBeGreaterThan(-1);
    expect(boundary).toBeLessThan(bootstrap.indexOf('fetch "$archive"'));
    expect(bootstrap).toContain('fetch SHA256SUMS.sigstore.json');
    expect(bootstrap).toContain('archive="deploy-${tag}.tar.gz"');
    expect(bootstrap).toContain('fetch "$archive"');
    expect(bootstrap).toContain("[ -f /etc/nullsink-service-isolation.prepared ]");
    expect(bootstrap.indexOf("[ -f /etc/nullsink-service-isolation.prepared ]")).toBeLessThan(
      bootstrap.indexOf('fetch "$archive"'),
    );
    const verify = bootstrap.indexOf('bash "$script_dir/verify-release.sh" "$tag" "$tmp" "$archive"');
    expect(verify).toBeGreaterThan(bootstrap.indexOf('fetch SHA256SUMS.sigstore.json'));
    expect(verify).toBeLessThan(bootstrap.indexOf('tar --no-same-owner'));
    expect(bootstrap).not.toContain('--ignore-missing');
    expect(bootstrap).toContain('for required in deploy.sh lib.sh verify-release.sh; do');
    expect(bootstrap).not.toContain('bash /opt/nullsink/deploy/deploy.sh "$tag"');
    const contract = bootstrap.indexOf('cmp -s "$tmp/extracted/deploy/host-config-contract"');
    expect(contract).toBeGreaterThan(verify);
    expect(contract).toBeLessThan(bootstrap.indexOf('bash "$tmp/extracted/deploy/deploy.sh" "$tag"'));
    expect(bootstrap).toContain('release lacks the ansible-v1 ownership contract');
  });

});
