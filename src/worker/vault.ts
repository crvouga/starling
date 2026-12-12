/**
 * AES-256-GCM sealing for secrets held in a User Durable Object (model endpoint API keys).
 *
 * The key is the deployment's `STARLING_VAULT_KEY` (32 random bytes, base64). Each sealed value is
 * bound to its context (`additionalData`: purpose, owner, record id, field), so a ciphertext copied
 * to another user, record or field fails to open instead of decrypting there.
 */

const utf8 = new TextEncoder();
const IV_BYTES = 12;

export class VaultUnavailableError extends Error {
  constructor() {
    super(
      "This deployment cannot store API keys: the STARLING_VAULT_KEY secret is missing or is not 32 bytes of base64. Ask the operator to set it (see docs/DEPLOYMENT.md).",
    );
    this.name = "VaultUnavailableError";
  }
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
}

async function importKey(vaultKey: string | undefined): Promise<CryptoKey> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(vaultKey ?? "");
  } catch {
    throw new VaultUnavailableError();
  }
  if (bytes.length !== 32) throw new VaultUnavailableError();
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** True when the deployment can seal secrets. */
export function vaultConfigured(vaultKey: string | undefined): boolean {
  try {
    return fromBase64(vaultKey ?? "").length === 32;
  } catch {
    return false;
  }
}

export async function sealSecret(vaultKey: string | undefined, context: readonly string[], plaintext: string): Promise<string> {
  const key = await importKey(vaultKey);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(JSON.stringify(context)) },
    key,
    utf8.encode(plaintext),
  );
  return `v1.${toBase64(iv)}.${toBase64(new Uint8Array(data))}`;
}

/** Throws when the value was sealed with another key or context, or was altered. */
export async function openSecret(vaultKey: string | undefined, context: readonly string[], sealed: string): Promise<string> {
  const key = await importKey(vaultKey);
  const [version, iv, data] = sealed.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("Stored secret has an unknown format.");
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: utf8.encode(JSON.stringify(context)) },
      key,
      fromBase64(data),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error(
      "The stored API key can no longer be decrypted (the deployment's STARLING_VAULT_KEY changed). Enter the key again in Settings → Models.",
    );
  }
}
