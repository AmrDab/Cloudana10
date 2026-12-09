import { describe, expect, it } from "vitest";
import { sshKeyProblem } from "../../../shared/ssh-key.js";

// Real public keys made with ssh-keygen for this test (the private halves were thrown away).
const ED25519 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKWnZ8TqDMRDUvdKy/ddHLfsgEVBdA2mGeSK5+ZHpwi/ me@laptop";
const RSA_2048 =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCfinOdpkQ3J0xGiY4C7sA55hVvIksxnIMUeCRX5WqRNFPwmA0B4DcUq2mv6gsfnp48A5XgTwRzcGFqEKQdrtxfjZ/CtPIJdwYWYelC+kY9ib2m2N9aDd+8eAVfAVON1GXlqHZYKTTHOzZ4HgQ4yZ8u2n/+gvRGgKHKeNKrMPssI9urRobdlkIeZDCxBAC8+mI3eJcYiXT51fMDNNAZ57rxLBAX+tMSlo4bjyy0XoTiKiYaHV1vISoU6vxN/vYhIOawEJ8aWFDYR8XD3cWq1dhbK6KGQff7LiPrmv4q9HxBRks61ftGtFXWv+2p13AYbHccOjzx3Sz7pQ2z+zfdTwY/ rsa@test";
const RSA_1024 =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDCFVtmDFo2VUZowSSv3xJuHXYJyqiMH33xTuTOcF1nHwPl7ai32W3agZkTvdZrgbdHBMWOCOr+gwrga416jvhca2kyQV1U/AfsKWyGHAlyQCkhI7F5RoCogvKiCtSE24Gn9qi7zPViVqArcrgNx1/lMxVeg5VEbRR2Mbl4K1mpfw==";
const ECDSA_256 =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBJb/xXeOH9Y9NGsLHlJcA40o26RZB6V+HyvPkdKCrne5Jif3QhbOC0cMScVVbwhLcYP8Kf33UEfp75Y/EdSDEcU=";
const ECDSA_384 =
  "ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBJSDa51b3w0F8dTMD3vdDJpAZlLc+vHyceks/d7JGwz8tylCYtgE952flepzWiQ4Uoo7T6kNBFpVPNjGqX2DDx0Q7fFg0FICZkx5IC9+ryZpWGW+NmANFDPEr38VbBh5eQ==";
const ECDSA_521 =
  "ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBAERRiSJ1O/CjuHZbw/ZL1qDkBbMqqTjiIeyFsCHrJ0J9B1ELg72tLUCxH5GPddRRr8VpudSIgJUcJoPksUPG0FYXgEDE2ZAgEsZkQEGrruScV3xtHoIbVv2Lb47VMgvEqlSW7ejJgdQl8K6TyBfjMTq0PtnBWQl7twX7Y6OTZKX2/U3dA== a b c";

/** A key blob from its fields (uint32 big-endian length + bytes each), base64. */
function blob(...fields: (string | Uint8Array)[]): string {
  const parts = fields.map((f) => (typeof f === "string" ? new TextEncoder().encode(f) : f));
  const out = Buffer.alloc(parts.reduce((n, p) => n + 4 + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.writeUInt32BE(p.length, at);
    out.set(p, at + 4);
    at += 4 + p.length;
  }
  return out.toString("base64");
}
const bytes32 = new Uint8Array(32).fill(7);
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("ssh public keys", () => {
  it("accepts real ed25519, rsa (2048+) and ecdsa keys, with or without a comment", () => {
    for (const k of [ED25519, RSA_2048, ECDSA_256, ECDSA_384, ECDSA_521, ED25519.replace(/ me@laptop$/, "")]) expect(sshKeyProblem(k), k).toBeNull();
  });

  it("refuses security-key (sk-) keys until the node agent accepts them", () => {
    expect(sshKeyProblem(`sk-ssh-ed25519@openssh.com ${blob("sk-ssh-ed25519@openssh.com", bytes32, "ssh:")} yubikey`)).not.toBeNull();
    const point = new Uint8Array(65).fill(4);
    expect(sshKeyProblem(`sk-ecdsa-sha2-nistp256@openssh.com ${blob("sk-ecdsa-sha2-nistp256@openssh.com", "nistp256", point, "ssh:")}`)).not.toBeNull();
  });

  it("refuses lines that are not '<type> <base64> [comment]'", () => {
    for (const k of ["", "hello", "ssh-dss AAAAB3NzaC1kc3M=", "ssh-ed25519", "ssh-ed25519 not*base64", "AAAAC3NzaC1lZDI1NTE5", `${ED25519}\nrm -rf /`, `command="sh" ${ED25519}`]) {
      expect(sshKeyProblem(k), k).toMatch(/<type> <base64> \[comment\]/);
    }
  });

  it("refuses key data that does not decode to a key of the named type", () => {
    const junk = [
      "ssh-rsa notakey", // the audit's case: base64 characters, but not a key
      "ssh-rsa AAAA", // decodes, too short to hold anything
      ED25519.replace(/^ssh-ed25519/, "ssh-rsa"), // an ed25519 blob under another name
      `ssh-ed25519 ${b64("ssh-ed25519")}`, // the name without a length prefix
      `ssh-ed25519 ${blob("ssh-ed25519")}`, // the name and nothing else
      `ssh-ed25519 ${blob("ssh-ed25519", new Uint8Array(31))}`, // a short key
      `ssh-ed25519 ${blob("ssh-ed25519", bytes32, "extra")}`, // trailing fields
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0", // truncated: the length says 32 bytes, 2 follow
      ECDSA_256.replace(/^ecdsa-sha2-nistp256/, "ecdsa-sha2-nistp384"),
      `ecdsa-sha2-nistp256 ${blob("ecdsa-sha2-nistp256", "nistp384", new Uint8Array(65))}`, // curve name disagrees
    ];
    for (const k of junk) expect(sshKeyProblem(k), k).toMatch(/not valid base64|is not a .+ key/);
    expect(sshKeyProblem("ssh-rsa A")).toMatch(/not valid base64/);
  });

  it("refuses RSA keys under 2048 bits", () => {
    expect(sshKeyProblem(RSA_1024)).toMatch(/at least 2048 bits; this one has 1024/);
    // 257 bytes of zeros are long enough, but not a 2048-bit modulus.
    expect(sshKeyProblem(`ssh-rsa ${blob("ssh-rsa", new Uint8Array([1, 0, 1]), new Uint8Array(257))}`)).toMatch(/this one has 0/);
  });
});
