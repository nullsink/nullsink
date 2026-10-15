import { expect, test } from "bun:test";
import { readProxyToken } from "../src/http/proxy-token";

const req = (headers: Record<string, string>) => new Request("https://proxy.local", { headers });

test("either convention and matching credentials resolve to the same opaque token", () => {
  const cases: Record<string, string>[] = [
    { "x-api-key": "legacy-token" },
    { authorization: "bEaReR   legacy-token  " },
    { "x-api-key": "legacy-token", authorization: "Bearer legacy-token" },
    { "x-api-key": "legacy-token", authorization: "Basic ignored" },
    { "x-api-key": "", authorization: "Bearer legacy-token" },
    { "x-api-key": "legacy-token", authorization: "Bearer  " },
  ];
  for (const headers of cases) {
    expect(readProxyToken(req(headers))).toEqual({ kind: "token", token: "legacy-token" });
  }
});

test("different credentials conflict, including differences in token case", () => {
  expect(readProxyToken(req({ "x-api-key": "key", authorization: "Bearer KEY" })))
    .toEqual({ kind: "conflict" });
});

test("absent, empty and non-Bearer credentials remain missing", () => {
  const cases: Record<string, string>[] = [{}, { authorization: "Basic ignored" }, { authorization: "Bearer  " }, { "x-api-key": "" }];
  for (const headers of cases) expect(readProxyToken(req(headers))).toEqual({ kind: "missing" });
});
