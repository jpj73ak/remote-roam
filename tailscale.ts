// The Tailscale CLI, as the plugin's server code runs it: status, serve and funnel, and the funnel's marker file
// (the dead-man's switch's memory across a restart of Pi Roam). Server code only: every command is the owner's.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheRoot } from "./cache.ts";
import type { PeerData } from "./contract.ts";

/** How long one `tailscale` call may take. */
const TIMEOUT_MS = 30_000;

/** Runs `tailscale <args>`, answering its stdout; a failure carries its stderr. */
export function tailscale(args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("tailscale", [...args], { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
			if (error !== null) {
				const why = String(stderr || error.message).trim();
				reject(new Error(`tailscale ${args.join(" ")} failed: ${why}`));
			} else resolve(stdout);
		});
	});
}

/** Runs `tailscale <args>` synchronously (a shutdown path), answering whether it worked. */
export function tailscaleSync(args: readonly string[]): boolean {
	try {
		const run = spawnSync("tailscale", [...args], { timeout: 15_000, encoding: "utf8" });
		return run.status === 0;
	} catch {
		return false;
	}
}

/** The default Tailscale control server (what an empty `ControlURL` in the prefs means). */
const TAILSCALE_CONTROL = "https://controlplane.tailscale.com";

/** Which control server a Pi's `tailscale` client is joined to: Tailscale's own cloud, or a self-hosted one —
 *  Headscale (or another custom control server) — with its URL (the default Tailscale one when prefs keep none). */
export type TailscaleControl = { readonly server: "tailscale" | "headscale"; readonly url: string };

/** Classifies a `ControlURL` from the client's prefs: `tailscale.com` hosts are Tailscale's own; anything else
 *  (including an address that does not parse) is a self-hosted control server (Headscale). */
export function classifyControl(raw: string): TailscaleControl {
	const text = raw.trim();
	if (text === "") return { server: "tailscale", url: TAILSCALE_CONTROL };
	try {
		const parsed = new URL(text);
		const host = parsed.hostname.toLowerCase();
		if (host === "tailscale.com" || host.endsWith(".tailscale.com")) {
			return { server: "tailscale", url: parsed.origin };
		}
		return { server: "headscale", url: parsed.origin };
	} catch {
		// Not a URL: a custom control address written oddly — a self-hosted one, kept as given.
		return { server: "headscale", url: text };
	}
}

/** Reads which control server this Pi's `tailscale` client is joined to (`tailscale debug prefs` — the status
 *  JSON does not carry it). Throws when the CLI or its JSON fails; callers that only want it when known catch. */
export async function readTailscaleControl(): Promise<TailscaleControl> {
	const raw = await tailscale(["debug", "prefs"]);
	let json: { ControlURL?: unknown };
	try {
		json = JSON.parse(raw) as { ControlURL?: unknown };
	} catch {
		throw new Error("tailscale debug prefs did not answer JSON");
	}
	return classifyControl(typeof json.ControlURL === "string" ? json.ControlURL : "");
}

/** `tailscale status --json`'s answer, as the plugin reads it. */
type TailscaleJson = {
	BackendState?: string;
	CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string };
	Self?: { DNSName?: string };
	Peer?: Record<string, Record<string, unknown>>;
};

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function intOf(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/** Clips an untrusted string to its contract's maximum length. */
function clip(value: string, max: number): string {
	return value.length > max ? value.slice(0, max) : value;
}

/** Reads the tailnet's state: this host's MagicDNS name, the tailnet, and the peers with their path kinds. */
export async function readTailscale(): Promise<{ hostname: string; tailnet: string; peers: PeerData[] }> {
	const raw = await tailscale(["status", "--json"]);
	const json = JSON.parse(raw) as TailscaleJson;
	const hostname = text(json.Self?.DNSName).replace(/\.+$/, "");
	const tailnet = text(json.CurrentTailnet?.MagicDNSSuffix) || text(json.CurrentTailnet?.Name).replace(/\.+$/, "");
	const peers: PeerData[] = Object.values(json.Peer ?? {})
		.slice(0, 1000)
		.map((peer) => {
			const curAddr = text(peer.CurAddr) || text(peer.curAddr);
			const relay = text(peer.Relay) || text(peer.relay);
			return {
				id: clip(text(peer.ID) || text(peer.PublicKey) || text(peer.publicKey).slice(0, 40), 200),
				name: clip((text(peer.DNSName) || text(peer.HostName) || text(peer.hostName)).replace(/\.+$/, ""), 300),
				os: clip(text(peer.OS) || text(peer.os), 60),
				online: peer.Online === true || peer.online === true,
				// A peer with a current address has a direct WireGuard path; one with only a relay is DERP-carried.
				direct: curAddr !== "",
				relay: clip(relay, 60),
				lastSeen: clip(text(peer.LastSeen) || text(peer.lastSeen), 80),
				rx: intOf(peer.RxBytes ?? peer.rxBytes),
				tx: intOf(peer.TxBytes ?? peer.txBytes),
			};
		});
	return { hostname, tailnet, peers };
}

/** `tailscale serve status --json`'s answer, as the plugin reads it. */
type ServeJson = {
	Web?: Record<string, { Funnel?: boolean; Handlers?: Record<string, unknown> }>;
	AllowFunnel?: Record<string, boolean>;
};

/** What `tailscale serve status --json` says in one call: whether a funnel is on, and the host names serve has proxies for. */
export type ServeRead = {
	readonly funnelOn: boolean;
	readonly hostnames: readonly string[];
};

/** Reads `tailscale serve status --json` once; `undefined` when the CLI cannot answer at all. */
export async function readServe(): Promise<ServeRead | undefined> {
	try {
		const json = JSON.parse(await tailscale(["serve", "status", "--json"])) as ServeJson;
		// Current CLI: a top-level `AllowFunnel` map; older: `Funnel` in the Web entry.
		let funnelOn = false;
		for (const allowed of Object.values(json.AllowFunnel ?? {})) {
			if (allowed === true) funnelOn = true;
		}
		const hostnames: string[] = [];
		for (const [name, entry] of Object.entries(json.Web ?? {})) {
			if (entry.Funnel === true) funnelOn = true;
			if (Object.keys(entry.Handlers ?? {}).length > 0) hostnames.push(name);
		}
		return { funnelOn, hostnames };
	} catch {
		return undefined; // no `tailscale`, or no serve at all
	}
}

/** Whether a funnel is on (a serve entry funnel is allowed for; `AllowFunnel` in current, `Funnel` in older CLI). */
export async function funnelIsOn(): Promise<boolean | undefined> {
	const read = await readServe();
	return read === undefined ? undefined : read.funnelOn;
}

/** The marker file's directory: the plugin's cache root (the funnel's marker lives there). */
function markerDir(): string {
	return cacheRoot();
}

/** The marker file: the funnel the plugin opened, and when it closes (`null` with none). */
function markerPath(): string {
	return join(markerDir(), "funnel.json");
}

/** Reads the marker: the funnel's expiry (epoch ms), or `null` with no marker. */
export function markerRead(): number | null {
	try {
		const json = JSON.parse(readFileSync(markerPath(), "utf8")) as { until?: unknown };
		return typeof json.until === "number" && Number.isFinite(json.until) ? json.until : null;
	} catch {
		return null;
	}
}

/** Writes the marker: the funnel the plugin opened closes at `until` (epoch ms). */
export function markerWrite(until: number): void {
	try {
		mkdirSync(markerDir(), { recursive: true });
		writeFileSync(markerPath(), JSON.stringify({ until }), { mode: 0o600 });
	} catch {
		// No marker then: the in-process timer still closes the funnel.
	}
}

/** Takes the marker away (the funnel is closed or was never the plugin's). */
export function markerClear(): void {
	try {
		rmSync(markerPath(), { force: true });
	} catch {
		// gone already
	}
}

/** Whether a marker says the funnel is still open (the marker outlives a restart of Pi Roam). */
export function markerFunnelOpen(): boolean {
	const until = markerRead();
	return until !== null && until > Date.now();
}

/** Runs `tailscale funnel --bg off` and takes the marker away. Best effort: answers whether the CLI worked. */
export function funnelOffSync(): boolean {
	const ok = tailscaleSync(["funnel", "--bg", "off"]);
	markerClear();
	return ok;
}

/** The same, asynchronously. */
export async function funnelOff(): Promise<void> {
	try {
		await tailscale(["funnel", "--bg", "off"]);
	} finally {
		markerClear();
	}
}

/** Parses a duration (`30m`, `2h`, `8h`, `90d`) to milliseconds; at most 90 days (3 months). */
export function durationMs(duration: string): number | undefined {
	const match = /^([1-9][0-9]*)([smhd])$/.exec(duration);
	if (match === null) return undefined;
	const n = Number(match[1]);
	const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "s" | "m" | "h" | "d"];
	const ms = n * unit;
	return ms > 90 * 86_400_000 ? undefined : ms;
}

/** Rewrites a link made for `http://127.0.0.1:<port>` (or any loopback origin) to `origin`, keeping its path and hash. */
export function rewriteLink(url: string, origin: string): string {
	try {
		const parsed = new URL(url);
		if (
			origin !== "" &&
			(parsed.hostname === "localhost" ||
				parsed.hostname === "127.0.0.1" ||
				parsed.hostname === "::1" ||
				parsed.hostname === "[::1]")
		) {
			return `${origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
		}
		return url;
	} catch {
		return url;
	}
}

/** Whether `file` is a path that exists. */
export function fileExists(path: string): boolean {
	return existsSync(path);
}

/** A fresh owner link, as `pi-roam login --link` prints it (this server's own CLI, over the data directory's socket). */
export async function freshOwnerLink(): Promise<string> {
	const cli = process.argv[1] ?? "";
	if (cli === "" || !fileExists(cli)) throw new Error("Cannot find this Pi's pi-roam command line");
	const node = process.execPath;
	const out = await new Promise<string>((resolve, reject) => {
		execFile(node, [cli, "login", "--link"], { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
			if (error !== null) reject(new Error(String(stderr || error.message).trim()));
			else resolve(stdout);
		});
	});
	const match = /https?:\/\/\S+/.exec(out);
	if (match === null) throw new Error(`pi-roam login --link printed no link: ${out.trim().slice(0, 200)}`);
	return match[0];
}
