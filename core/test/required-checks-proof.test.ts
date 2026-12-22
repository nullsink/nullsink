import { expect, test } from "bun:test";
import manifest from "../../package.json";

test("the root check command uses the shared runner", () => {
  expect(manifest.scripts.check).toBe("bash core/scripts/proof-mismatch.sh");
});
