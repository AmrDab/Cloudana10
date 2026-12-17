/**
 * Where the CLI keeps its API key: CLOUDANA_API_KEY in the environment, else ~/.cloudana/config.json (mode 0600,
 * written by `cloudana login`). CLOUDANA_API overrides the API origin the same way. The origin may be a comma list
 * (`https://api.a.example,https://api.b.example`): the client tries them in order and stays on the one that answers.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_API = "https://api.cloudana.io";

/**
 * The API origins in a comma list (or an array), each without its trailing slash. Like the node agent: https only,
 * plain http just for localhost / 127.0.0.1 / [::1] (the API key travels in every request).
 */
export function parseApiUrls(value: string | readonly string[]): string[] {
  const list = (typeof value === "string" ? value.split(",") : [...value]).map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean);
  if (!list.length) throw new Error("no API URL given");
  for (const u of list) {
    if (!/^https:\/\/[^/]/i.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(u)) {
      throw new Error(`API URL must be https (got ${u}); plain http is allowed only for 127.0.0.1 / localhost`);
    }
  }
  return list;
}

export interface Config {
  apiKey?: string;
  api?: string;
  /** Where deployments live (`<id>.<sitesDomain>`): the only domain `cloudana ssh` sends the key to. */
  sitesDomain?: string;
}

export function configPath(home = process.env.CLOUDANA_HOME ?? homedir()): string {
  return path.join(home, ".cloudana", "config.json");
}

export async function loadConfig(): Promise<Config> {
  try {
    return JSON.parse(await readFile(configPath(), "utf8")) as Config;
  } catch {
    return {};
  }
}

export async function saveConfig(c: Config): Promise<string> {
  const file = configPath();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined); // Windows ignores modes; harmless
  return file;
}

export async function resolve(env: NodeJS.ProcessEnv = process.env): Promise<{ api: string; apiKey: string | null; sitesDomain: string | null }> {
  const c = await loadConfig();
  return {
    api: (env.CLOUDANA_API ?? c.api ?? DEFAULT_API).replace(/\/$/, ""),
    apiKey: env.CLOUDANA_API_KEY ?? c.apiKey ?? null,
    sitesDomain: env.CLOUDANA_SITES_DOMAIN ?? c.sitesDomain ?? null,
  };
}
