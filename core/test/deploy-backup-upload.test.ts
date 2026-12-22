import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("backup upload verifies durable pairs and rejects false success", () => {
  const suite = fileURLToPath(new URL("./test_backup_upload.py", import.meta.url));
  const result = Bun.spawnSync(["python3", suite], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
}, 30_000);
