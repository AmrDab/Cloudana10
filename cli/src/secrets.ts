/**
 * Sealed secrets from the command line (`secrets set`, `start --secret`): the values are sealed here, to the key of the
 * node that holds the deployment and bound to the deployment (shared/sealed.ts v2, as the console seals them), so the API
 * only ever stores ciphertext. `--secret-env KEY` reads the value from this process's environment, which keeps it out of
 * the command line and the shell history (a Terraform local-exec passes it in `environment`).
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { seal, sealedEnvAad } from "../../shared/sealed.js";

/** The API's env key rule (client/api deployment-spec.ts EnvKey). */
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** KEY=VALUE pairs and KEY names read from `env`, as one object; throws on a bad or repeated key or a missing variable. */
export function collectSecrets(pairs: string[], fromEnv: string[], env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: string, value: string) => {
    if (!ENV_KEY.test(key)) throw new Error(`secret key ${JSON.stringify(key)}: use letters, digits and _ (not starting with a digit)`);
    if (key in out) throw new Error(`secret ${key} given twice`);
    out[key] = value;
  };
  for (const p of pairs) {
    const at = p.indexOf("=");
    if (at <= 0) throw new Error(`secret ${JSON.stringify(p.slice(0, 40))}: want KEY=VALUE`);
    put(p.slice(0, at), p.slice(at + 1));
  }
  for (const key of fromEnv) {
    const value = env[key];
    if (value === undefined || value === "") throw new Error(`--secret-env ${key}: the variable is not set`);
    put(key, value);
  }
  return out;
}

/** The Ethereum address of an uncompressed secp256k1 public key (hex, with or without 0x / the 04 prefix included). */
export function addressOf(pubkeyHex: string): string {
  const pub = hexToBytes(pubkeyHex.replace(/^0x/, ""));
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error("node key is not an uncompressed secp256k1 public key");
  return "0x" + bytesToHex(keccak_256(pub.subarray(1)).subarray(12));
}

/**
 * Seal `secrets` for deployment `id` on `node`. The key the API returned must derive to that node's address (the
 * console checks the same): an API that swapped in another key would have to change the node it names as well.
 */
export function sealFor(id: string, node: string | null | undefined, nodePubkey: string | undefined, secrets: Record<string, string>): { sealedEnv: string; node: string } {
  if (!node || !nodePubkey) throw new Error(`deployment ${id} has no node yet, so there is no key to seal to: wait until it is assigned`);
  const pub = nodePubkey.replace(/^0x/, "");
  if (addressOf(pub) !== node.toLowerCase()) throw new Error(`the node key the API returned does not belong to node ${node}: not sealing`);
  return { sealedEnv: seal(pub, JSON.stringify(secrets), sealedEnvAad(id)), node };
}
