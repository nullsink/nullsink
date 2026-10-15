// Customer authentication is shared by balance and all inference routes. Accept either convention,
// but never silently choose an account when the two usable credentials disagree.
type ProxyToken = { kind: "token"; token: string } | { kind: "missing" | "conflict" };

export function readProxyToken(req: Request): ProxyToken {
  const apiKey = req.headers.get("x-api-key");
  const authorization = req.headers.get("authorization");
  const bearer = authorization ? /^Bearer\s+(.+)$/i.exec(authorization.trim())?.[1]?.trim() ?? null : null;

  if (apiKey && bearer && apiKey !== bearer) return { kind: "conflict" };
  const token = apiKey || bearer;
  return token ? { kind: "token", token } : { kind: "missing" };
}
