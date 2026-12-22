import { isValidTokenFormat, tokenChecksum } from "../../../../core/src/token-format";

export { isValidTokenFormat };

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateToken(): string {
  const random = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return `0sink_${random}${tokenChecksum(random)}`;
}

export function maskToken(token: string): string {
  return token ? `${token.slice(0, 6)}${"•".repeat(Math.max(0, token.length - 10))}${token.slice(-4)}` : "";
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
