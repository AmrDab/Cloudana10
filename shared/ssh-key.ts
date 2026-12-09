/**
 * SSH public keys for workstations and machines (`<type> <base64> [comment]`), shared by the API (the authority) and
 * the console form, so the form never accepts a key the API refuses. A line that only looks like a key
 * (`ssh-rsa notakey`) would rent a box nobody can log in to, so the key data must decode to a blob of the named type
 * (RFC 4253 §6.6: uint32 length + type name first), and RSA keys need a modulus of at least 2048 bits.
 */
export const SSH_KEY_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
] as const;

/** Printable ASCII only in the comment (the line becomes an env value on the node). */
export const SSH_PUBLIC_KEY =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,3})( [ -~]{1,256})?$/;

export const RSA_MIN_BITS = 2048;

/** The length-prefixed fields of a key blob, or null when the lengths do not add up. */
function fields(blob: Uint8Array): Uint8Array[] | null {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at < blob.length) {
    if (at + 4 > blob.length) return null;
    const len = ((blob[at] << 24) | (blob[at + 1] << 16) | (blob[at + 2] << 8) | blob[at + 3]) >>> 0;
    at += 4;
    if (at + len > blob.length) return null;
    out.push(blob.subarray(at, at + len));
    at += len;
  }
  return out;
}

/** Significant bits of an unsigned big-endian integer (an SSH mpint without its sign byte). */
function bits(n: Uint8Array): number {
  let i = 0;
  while (i < n.length && n[i] === 0) i++;
  if (i === n.length) return 0;
  return (n.length - i - 1) * 8 + (32 - Math.clz32(n[i]));
}

const text = (b: Uint8Array) => String.fromCharCode(...b);

/** Fields each type's blob holds: the type name first, then the key material (sk- keys add the application). */
const FIELD_COUNT: Record<(typeof SSH_KEY_TYPES)[number], number> = {
  "ssh-ed25519": 2,
  "ssh-rsa": 3,
  "ecdsa-sha2-nistp256": 3,
  "ecdsa-sha2-nistp384": 3,
  "ecdsa-sha2-nistp521": 3,
  "sk-ssh-ed25519@openssh.com": 3,
  "sk-ecdsa-sha2-nistp256@openssh.com": 4,
};

/** What is wrong with an SSH public key line, in plain words (null = a usable key). */
export function sshKeyProblem(line: string): string | null {
  const m = SSH_PUBLIC_KEY.exec(line);
  if (!m) return "An SSH public key is '<type> <base64> [comment]', type ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256/384/521 or sk-…@openssh.com.";
  const type = m[1] as (typeof SSH_KEY_TYPES)[number];
  let blob: Uint8Array;
  try {
    blob = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  } catch {
    return "The SSH key data is not valid base64.";
  }
  const f = fields(blob);
  const notType = `The SSH key data is not a ${type} key (copy the whole line of your .pub file).`;
  if (!f || f.length !== FIELD_COUNT[type] || text(f[0]) !== type) return notType;
  if (type.includes("ed25519") && f[1].length !== 32) return notType;
  if (type.includes("ecdsa") && text(f[1]) !== type.replace(/^(sk-)?ecdsa-sha2-|@openssh\.com$/g, "")) return notType;
  if (type === "ssh-rsa" && bits(f[2]) < RSA_MIN_BITS) return `RSA keys need at least ${RSA_MIN_BITS} bits; this one has ${bits(f[2])}. An ed25519 key is shorter and stronger.`;
  return null;
}
