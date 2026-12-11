/**
 * Automatic updates (README "Automatic updates"). The API offers a newer agent in the signed heartbeat body
 * (`agentUpdate: { version }`, only to nodes that announced `auto-update`); this agent writes that tag to the file the
 * host's systemd unit reads (CLOUDANA_IMAGE_TAG_FILE, bind-mounted from /etc/cloudana/agent-tag) and exits with code 0
 * at a safe point. The unit pulls the tag and starts it (Restart=always); a pull that fails, or an image that does not
 * stay up, falls back to the last tag that worked (/etc/cloudana/agent-tag.good).
 *
 * Never a downgrade, never a malformed tag, at most one attempt per version per hour (remembered in the data volume,
 * so a bad image that falls back cannot loop), and never while a deployment start/stop/purge or a job is in flight.
 */
import { accessSync, constants, readFileSync, statSync, writeFileSync } from "node:fs";

export const AUTO_UPDATE_CAPABILITY = "auto-update";
/** One attempt per version per this long. */
export const RETRY_MS = 60 * 60_000;
/** x.y.z, each part at most 6 digits (it becomes a Docker tag and a file's content). */
const SEMVER = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** Compare two x.y.z versions: negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

export interface AutoUpdateOptions {
  /** This agent's version. */
  version: string;
  /** CLOUDANA_AUTO_UPDATE=1. */
  enabled: boolean;
  /** CLOUDANA_IMAGE_TAG_FILE: set by the systemd unit (container image only); null elsewhere. */
  tagFile: string | null;
  /** Where attempts are remembered (in the agent's data volume, so they survive the restart). */
  stateFile: string;
  log: (msg: string) => void;
  exit?: (code: number) => void;
  now?: () => number;
}

export class AutoUpdater {
  private target: string | null = null;
  private readonly capableReason: string | null;

  constructor(private o: AutoUpdateOptions) {
    this.capableReason = !o.enabled
      ? "CLOUDANA_AUTO_UPDATE is not 1"
      : !o.tagFile
        ? "CLOUDANA_IMAGE_TAG_FILE is not set (not started by the cloudana-node unit)"
        : writableFile(o.tagFile)
          ? null
          : `${o.tagFile} is not a writable file`;
  }

  /** Announce `auto-update` only when this agent can actually hand the unit a new tag. */
  capable(): boolean {
    return this.capableReason === null;
  }

  /** Why not (for the boot log); null when capable. */
  reason(): string | null {
    return this.capableReason;
  }

  /** A verified heartbeat's `agentUpdate` (anything else: ignored). Remembers the newest valid offer above this version. */
  offer(update: unknown): void {
    if (!this.capable() || !update || typeof update !== "object") return;
    const v = (update as { version?: unknown }).version;
    if (typeof v !== "string" || !SEMVER.test(v) || !SEMVER.test(this.o.version)) return;
    if (compareVersions(v, this.o.version) <= 0) return; // never a downgrade, nor the same version again
    if (this.target === null || compareVersions(v, this.target) > 0) this.target = v;
  }

  /** The offered version waiting for a safe point (tests / inspection). */
  pending(): string | null {
    return this.target;
  }

  /**
   * Call at a point where no job runs; `idle`: no deployment command in flight. Writes the tag and exits when an offer
   * is pending, this is a safe point and the version was not tried within the hour. Returns whether it exited.
   */
  maybeExit(idle: boolean): boolean {
    const v = this.target;
    if (!v || !idle) return false;
    const now = (this.o.now ?? Date.now)();
    const attempts = this.attempts();
    if (now - (attempts[v] ?? -Infinity) < RETRY_MS) return false;
    try {
      writeFileSync(this.o.stateFile, JSON.stringify({ [v]: now }));
      writeFileSync(this.o.tagFile!, `${v}\n`); // in place: the file is a bind mount, a rename would not reach the host
    } catch (err) {
      this.o.log(`auto-update: cannot write the tag (${(err as Error).message}) — staying on ${this.o.version}`);
      this.target = null;
      return false;
    }
    this.o.log(`auto-update: ${this.o.version} → ${v} (wrote ${this.o.tagFile}); exiting so the cloudana-node unit restarts on the new image`);
    (this.o.exit ?? process.exit)(0);
    return true;
  }

  private attempts(): Record<string, number> {
    try {
      const a = JSON.parse(readFileSync(this.o.stateFile, "utf8"));
      return a && typeof a === "object" && !Array.isArray(a) ? a : {};
    } catch {
      return {};
    }
  }
}

function writableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
