// The OpenTunnel door's machinery: the `opentunnel` CLI run against this plugin's own XDG directories (never the
// machine's own, never a login service), its control socket, its routes file, its access log, and the download of
// its static binary (checksum-verified against the release's SHA256SUMS). The door's stored state is one document,
// read and written through `TunnelStore`; its admitted host names derive from it for Pi Roam's HTTP admission.
// Server code only: it checks no caller (the access kind's control tick decides who reaches it).

import { execFile, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { delimiter, dirname, join } from "node:path";
import {
	arr,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { cacheRoot } from "./cache.ts";
import { LinkId } from "./contract.ts";
import { roamPlugin } from "./plugin.ts";

/** The one profile the plugin keeps: one tunnel per Pi. */
const PROFILE = "pi";

/** The plugin's own root for OpenTunnel: its XDG dirs, its copy of the binary, its empty PATH directory. */
function otRoot(): string {
	return join(cacheRoot(), "opentunnel");
}

function configHome(): string {
	return join(otRoot(), "config");
}

function dataHome(): string {
	return join(otRoot(), "data");
}

function stateHome(): string {
	return join(otRoot(), "state");
}

function runtimeHome(): string {
	return join(otRoot(), "run");
}

/** This plugin's own copy of the opentunnel binary: what the Download button installs and the fallback lookup finds. */
export function binCopy(): string {
	return join(otRoot(), "opentunnel");
}

/** The routes file the daemon reads (`$XDG_CONFIG_HOME/opentunnel/<profile>.toml`). */
function routeConfigPath(): string {
	return join(configHome(), "opentunnel", `${PROFILE}.toml`);
}

/** The tunnel identity the CLI writes (`$XDG_DATA_HOME/opentunnel/<profile>/tunnel.json`). */
function identityPath(): string {
	return join(dataHome(), "opentunnel", PROFILE, "tunnel.json");
}

/** The daemon's log: startup notes and `event={…}` lines (`connection-opened`, `connection-closed`, …). */
function daemonLogPath(): string {
	return join(stateHome(), "opentunnel", PROFILE, "daemon.log");
}

/** The daemon's control socket (`$XDG_RUNTIME_DIR/opentunnel/<profile>.sock`). */
function socketPath(): string {
	return join(runtimeHome(), "opentunnel", `${PROFILE}.sock`);
}

/** Creates `dir` as a private (0700) directory of ours. */
function ensurePrivate(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Not ours to chmod (a mount point, say); the CLI checks its own runtime directory itself.
	}
}

/** The plugin's OpenTunnel root whose directories were ensured last (a cache root change re-ensures). */
let ensuredRoot = "";

/** Creates the plugin's OpenTunnel directories, private to the server's user. */
function ensureDirs(): void {
	const root = otRoot();
	if (ensuredRoot === root && existsSync(join(root, "bin"))) return;
	for (const dir of [
		otRoot(),
		configHome(),
		dirname(routeConfigPath()),
		dataHome(),
		stateHome(),
		runtimeHome(),
		dirname(socketPath()),
		// Where `PATH` points: empty, so the CLI finds no service manager (see `cliEnv`).
		join(otRoot(), "bin"),
	]) {
		ensurePrivate(dir);
	}
	ensuredRoot = root;
}

/** Where `opentunnel` is: `$OPENTUNNEL_BIN`, this plugin's copy in its cache, or on PATH; `undefined` when nowhere. */
export function opentunnelBin(): string | undefined {
	const set = process.env.OPENTUNNEL_BIN;
	if (set !== undefined && set !== "" && existsSync(set)) return set;
	if (existsSync(binCopy())) return binCopy();
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		const candidate = join(dir, "opentunnel");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

/** Whether the `opentunnel` binary is on this machine. */
export function opentunnelInstalled(): boolean {
	return opentunnelBin() !== undefined;
}

/**
 * The environment every `opentunnel` command runs with: this plugin's XDG directories (never the machine's defaults)
 * and a `PATH` naming one empty directory of ours — so the CLI finds no `systemctl`/`launchctl`, `up` runs a plain
 * detached `serve`, and the door never registers a login service that would outlive its closing time.
 */
function cliEnv(): NodeJS.ProcessEnv {
	ensureDirs();
	// A minimal environment: the machine's other secrets in the Pi Roam server's environment are not the downloaded
	// binary's to read. Only what a CLI needs to find its home, its locale and (for downloads) TLS certificates.
	const env: NodeJS.ProcessEnv = {
		XDG_CONFIG_HOME: configHome(),
		XDG_DATA_HOME: dataHome(),
		XDG_STATE_HOME: stateHome(),
		XDG_RUNTIME_DIR: runtimeHome(),
		PATH: join(otRoot(), "bin"),
	};
	for (const key of [
		"HOME",
		"TMPDIR",
		"TMP",
		"TEMP",
		"LANG",
		"LC_ALL",
		"LC_CTYPE",
		"TZ",
		"SSL_CERT_FILE",
		"SSL_CERT_DIR",
		"USER",
		"LOGNAME",
	]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

/** Runs `opentunnel --profile pi <args>` in the plugin's own directories; answers its output or throws its words. */
function runCli(args: readonly string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
	const bin = opentunnelBin();
	if (bin === undefined) {
		return Promise.reject(
			new Error("OpenTunnel is not installed: download the `opentunnel` binary (Download) or set $OPENTUNNEL_BIN"),
		);
	}
	return new Promise((resolve, reject) => {
		execFile(
			bin,
			["--profile", PROFILE, ...args],
			{ env: cliEnv(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error !== null) {
					const said = `${String(stderr).trim()} ${String(stdout).trim()}`.trim();
					reject(new Error(said === "" ? error.message : `opentunnel ${args.join(" ")}: ${said.slice(0, 400)}`));
				} else {
					resolve({ stdout: String(stdout), stderr: String(stderr) });
				}
			},
		);
	});
}

/** What the daemon's control socket answers (`status`, `reload`, `stop`): one JSON line. */
type ControlAnswer = {
	readonly ok?: boolean;
	readonly status?: {
		readonly pid?: number;
		readonly phase?: string;
		readonly last_error?: string | null;
		readonly tunnel?: {
			readonly state?: string;
			readonly connections?: number;
			readonly last_error?: string | null;
		};
	};
	readonly error?: string;
};

/** The daemon's state as the door reads it. */
export type TunnelDaemon = {
	readonly pid: number;
	/** `no-tunnel`, `provisioning`, `running` or `stopped`. */
	readonly phase: string;
	/** `waiting-routes`, `connecting`, `connected`, `reconnecting` or `stopped`. */
	readonly tunnelState: string;
	readonly connections: number;
	readonly lastError: string | null;
};

/** One request to the control socket; `undefined` when no daemon answers (no socket, refused, bad answer). */
function control(command: "status" | "reload" | "stop"): Promise<ControlAnswer | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		let text = "";
		const finish = (value: ControlAnswer | undefined) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		const socket = connect(socketPath());
		const timeout = setTimeout(() => {
			socket.destroy();
			finish(undefined);
		}, 2_500);
		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ command })}\n`);
		});
		socket.on("data", (chunk) => {
			text += String(chunk);
			if (text.includes("\n")) socket.end();
		});
		socket.on("end", () => {
			clearTimeout(timeout);
			try {
				finish(JSON.parse(text) as ControlAnswer);
			} catch {
				finish(undefined);
			}
		});
		socket.on("error", () => {
			clearTimeout(timeout);
			finish(undefined);
		});
	});
}

/** The daemon's state now, or `undefined` when none answers. */
export async function daemonStatus(): Promise<TunnelDaemon | undefined> {
	const answer = await control("status");
	if (answer === undefined || answer.ok !== true || answer.status === undefined) return undefined;
	const status = answer.status;
	const error = status.tunnel?.last_error ?? status.last_error ?? null;
	return {
		pid: typeof status.pid === "number" ? status.pid : 0,
		phase: typeof status.phase === "string" ? status.phase : "",
		tunnelState: typeof status.tunnel?.state === "string" ? status.tunnel.state : "",
		connections: typeof status.tunnel?.connections === "number" ? status.tunnel.connections : 0,
		lastError: typeof error === "string" && error !== "" ? error : null,
	};
}

/** Tells a running daemon to re-read its routes file. Best effort: a stopped daemon reads it when it next runs. */
export async function reloadRoutes(): Promise<void> {
	await control("reload");
}

/** The tunnel's identity, as the CLI saved it: its id and public hostname (`<id>.opentunnel.xyz`). */
export function readIdentity(): { readonly id: string; readonly hostname: string } | undefined {
	try {
		const json = JSON.parse(readFileSync(identityPath(), "utf8")) as { id?: unknown; hostname?: unknown };
		const id = typeof json.id === "string" ? json.id : "";
		const hostname = typeof json.hostname === "string" ? json.hostname : "";
		return id !== "" && hostname !== "" ? { id, hostname } : undefined;
	} catch {
		return undefined;
	}
}

/** Writes the routes file the daemon serves (`route` → `127.0.0.1:<port>`), 0600, sorted; no routes is an empty table.
 *  Written to a temp file in the same directory and renamed over the target, so the daemon never reads a truncated one. */
export function writeRoutes(routes: Readonly<Record<string, string>>): void {
	ensureDirs();
	let content = "[routes]\n";
	for (const name of Object.keys(routes).sort()) content += `${name} = ${JSON.stringify(routes[name])}\n`;
	const target = routeConfigPath();
	const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, content, { mode: 0o600 });
		try {
			chmodSync(temp, 0o600);
		} catch {
			// The temp file exists; its mode is ours to set on creation.
		}
		renameSync(temp, target);
	} catch (failure) {
		rmSync(temp, { force: true });
		throw failure;
	}
}

/** A fresh random route name: 16 lowercase hex characters (64 bits), none of `taken` — the same shape the CLI makes. */
export function randomRoute(taken: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 8; attempt++) {
		const name = randomBytes(8).toString("hex");
		if (!taken.has(name)) return name;
	}
	throw new Error("could not generate an unused OpenTunnel route name");
}

/** The public host a route opens at: `<route>.<hostname>` (no scheme). */
export function routeHost(route: string, hostname: string): string {
	return `${route}.${hostname}`;
}

/** Opens a session: creates the tunnel on first use (waiting for its certificate, minutes at worst) and starts the service. */
export async function runUp(): Promise<void> {
	await runCli(["up"], 6 * 60_000);
}

/**
 * Ends the service: the CLI's `down`; when it cannot, the daemon's own socket, then SIGTERM/SIGKILL on the pid the
 * socket names. Throws when the daemon is still alive at the end: a door reported closed while the relay still serves
 * its old routes would break the dead-man's switch.
 */
export async function runDown(): Promise<void> {
	const bin = opentunnelBin();
	if (bin === undefined) return;
	try {
		await runCli(["down"], 20_000);
	} catch {
		// The CLI could not end it; end it through the daemon's socket.
	}
	let status = await daemonStatus();
	if (status === undefined) return;
	await control("stop");
	for (let i = 0; i < 40; i++) {
		status = await daemonStatus();
		if (status === undefined) return;
		await new Promise((resolveWait) => setTimeout(resolveWait, 100));
	}
	if (status !== undefined) {
		const pid = status.pid;
		if (pid > 0 && pid !== process.pid) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// already gone
			}
			for (let i = 0; i < 20; i++) {
				if ((await daemonStatus()) === undefined) return;
				await new Promise((resolveWait) => setTimeout(resolveWait, 100));
			}
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
			for (let i = 0; i < 20; i++) {
				if ((await daemonStatus()) === undefined) return;
				await new Promise((resolveWait) => setTimeout(resolveWait, 100));
			}
		}
		throw new Error(`opentunnel did not stop: the service is still running${pid > 0 ? ` (pid ${pid})` : ""}`);
	}
}

/** Ends the service synchronously (a shutdown path). Best effort. */
export function stopTunnelSync(): void {
	const bin = opentunnelBin();
	if (bin === undefined) return;
	try {
		spawnSync(bin, ["--profile", PROFILE, "down"], { env: cliEnv(), timeout: 8_000, stdio: "ignore" });
	} catch {
		// Shutdown is going on regardless.
	}
}

/** One connection event of the daemon's access log. */
export type TunnelVisitEvent = {
	readonly at: number;
	readonly event: "open" | "close";
	readonly peer: string;
	readonly route: string;
};

/**
 * The daemon's access log's connection events, oldest first: `connection-opened`/`connection-closed` lines of
 * `daemon.log` (`event={…}`), their ISO time as epoch ms. A close takes the peer of the connection it opened with.
 */
export function readVisits(limit = 40): TunnelVisitEvent[] {
	let text = "";
	try {
		// Only the tail of the log: it grows across sessions and is never rotated; 256 KB is plenty for recent visits.
		const path = daemonLogPath();
		const size = statSync(path).size;
		const want = Math.min(size, 256 * 1024);
		if (want === 0) return [];
		const buffer = Buffer.alloc(want);
		const fd = openSync(path, "r");
		try {
			readSync(fd, buffer, 0, want, size - want);
		} finally {
			closeSync(fd);
		}
		text = buffer.toString("utf8");
		if (want < size) {
			// Drop the partial first line the tail started in the middle of.
			const newline = text.indexOf("\n");
			text = newline < 0 ? "" : text.slice(newline + 1);
		}
	} catch {
		return [];
	}
	const peers = new Map<number, string>();
	const events: TunnelVisitEvent[] = [];
	for (const line of text.split("\n").slice(-600)) {
		const at = line.indexOf("event=");
		if (at < 0) continue;
		let event: { type?: unknown; conn?: unknown; route?: unknown; peer?: unknown };
		try {
			event = JSON.parse(line.slice(at + "event=".length).trim()) as typeof event;
		} catch {
			continue;
		}
		if (typeof event.type !== "string" || typeof event.conn !== "number" || typeof event.route !== "string") continue;
		const stamp = Date.parse(line.slice(0, line.indexOf(" ")));
		const time = Number.isFinite(stamp) ? stamp : Date.now();
		if (event.type === "connection-opened") {
			const peer = typeof event.peer === "string" ? event.peer : "";
			peers.set(event.conn, peer);
			events.push({ at: time, event: "open", peer, route: event.route });
		} else if (event.type === "connection-closed") {
			events.push({ at: time, event: "close", peer: peers.get(event.conn) ?? "", route: event.route });
		}
	}
	return events.slice(-limit);
}

/** The release the Download button installs: a tested, pinned one; its checksums come from the release's SHA256SUMS. */
const RELEASE = "v0.7.0";
const RELEASES = `https://github.com/anomalyco/opentunnel/releases/download/${RELEASE}`;
/** The checksum list is a few small lines; the archive is a few megabytes. */
const SUMS_MAX_BYTES = 1 * 1024 * 1024;
const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;

/** Reads a response body up to `max` bytes, refusing a declared or streamed size past it before buffering more. */
async function readAtMost(response: Response, max: number, what: string): Promise<Buffer> {
	const declared = Number(response.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > max) throw new Error(`${what} is unexpectedly large`);
	if (response.body === null) return Buffer.alloc(0);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;
			total += value.byteLength;
			if (total > max) {
				await reader.cancel().catch(() => {});
				throw new Error(`${what} is unexpectedly large`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}

/**
 * Downloads this plugin's copy of the `opentunnel` binary from GitHub releases into its cache, verifying the
 * archive's SHA-256 against the release's `SHA256SUMS` before anything is unpacked or kept. Never replaces a
 * binary that is already installed (the lookup finds that one first). Answers the installed path.
 */
export async function downloadOpenTunnel(): Promise<string> {
	const os = process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : "";
	const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : "";
	if (os === "" || arch === "") {
		throw new Error(`no opentunnel binary is published for this platform (${process.platform} ${process.arch})`);
	}
	const asset = `opentunnel-${os}-${arch}.tar.gz`;
	const sumsResponse = await fetch(`${RELEASES}/SHA256SUMS`, { signal: AbortSignal.timeout(30_000) });
	if (!sumsResponse.ok) throw new Error(`opentunnel's checksums could not be fetched (HTTP ${sumsResponse.status})`);
	const sums = (await readAtMost(sumsResponse, SUMS_MAX_BYTES, "the opentunnel release's checksums")).toString("utf8");
	const line = sums
		.split("\n")
		.map((row) => row.trim())
		.find((row) => row.endsWith(asset) || row.endsWith(`*${asset}`));
	if (line === undefined) throw new Error(`the opentunnel release has no checksum for ${asset}`);
	const want = line.split(/\s+/)[0]?.toLowerCase() ?? "";
	if (!/^[0-9a-f]{64}$/.test(want)) throw new Error("the opentunnel release's checksum line is not a SHA-256");
	const response = await fetch(`${RELEASES}/${asset}`, { signal: AbortSignal.timeout(120_000) });
	if (!response.ok) throw new Error(`the opentunnel binary could not be downloaded (HTTP ${response.status})`);
	const bytes = await readAtMost(response, ARCHIVE_MAX_BYTES, "the downloaded opentunnel archive");
	const got = createHash("sha256").update(bytes).digest("hex");
	if (got !== want)
		throw new Error("the downloaded opentunnel archive does not match the release's SHA-256: nothing installed");
	ensureDirs();
	const dir = mkdtempSync(join(otRoot(), "unpack-"));
	try {
		const archive = join(dir, asset);
		writeFileSync(archive, bytes, { mode: 0o600 });
		await new Promise<void>((resolve, reject) => {
			execFile("tar", ["-xzf", archive, "-C", dir, "opentunnel"], { timeout: 30_000 }, (error, _stdout, stderr) => {
				if (error !== null)
					reject(new Error(`unpacking the opentunnel archive failed: ${String(stderr).trim().slice(0, 200)}`));
				else resolve();
			});
		});
		const unpacked = join(dir, "opentunnel");
		if (!existsSync(unpacked)) throw new Error("the opentunnel archive did not hold the opentunnel binary");
		chmodSync(unpacked, 0o755);
		renameSync(unpacked, binCopy());
		chmodSync(binCopy(), 0o755);
		return binCopy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// --- The stored state ------------------------------------------------------

/** One per-link route on the door: its random route name, its ledger row, and its full public URL. */
export const TunnelRoute = obj({ route: str({ max: 64 }), link: LinkId, url: str({ max: 400 }) });
export type TunnelRouteData = Static<typeof TunnelRoute>;

/** A ledger row whose address died before its time (a revoke, a rotation, a stop): the ledger reads it `revoked`. */
export const TunnelRevocation = obj({ link: LinkId, route: str({ max: 64 }), at: int() });
export type TunnelRevocationData = Static<typeof TunnelRevocation>;

/** The OpenTunnel door's own stored state, as the plugin keeps it across restarts. */
export const TunnelDoor = obj({
	/** The tunnel's public host (`<id>.opentunnel.xyz`); `""` until a tunnel exists. */
	hostname: str(),
	/** The door's route name (16 hex); `""` while the door is closed. */
	doorRoute: str(),
	/** The ledger row of the door's current address; `null` while closed. */
	doorLink: union([nul(), LinkId]),
	/** When the door opened, and when it closes of itself (epoch ms); `0` while closed. */
	startedAt: int(),
	expiresAt: int(),
	/** Per-link routes alive now. */
	links: arr(TunnelRoute, { max: 256 }),
	/** Recent revocations (at most 200), so the ledger reads those rows `revoked`. */
	revoked: arr(TunnelRevocation, { max: 200 }),
	/** The last problem a start or a command left; `""` when none. */
	error: str(),
});
export type TunnelDoorData = Static<typeof TunnelDoor>;

/** The door's stored state: one singleton document (one door per Pi). */
export const TunnelDoc = roamPlugin.document("tunnel", {
	schema: TunnelDoor,
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: (): TunnelDoorData => ({
		hostname: "",
		doorRoute: "",
		doorLink: null,
		startedAt: 0,
		expiresAt: 0,
		links: [],
		revoked: [],
		error: "",
	}),
});

/** The host names the door admits while it is open: every live route's host (`<route>.<hostname>`), none while off. */
export function tunnelHostsOf(state: TunnelDoorData): string[] {
	if (state.hostname === "") return [];
	const hosts: string[] = [];
	if (state.doorRoute !== "") hosts.push(routeHost(state.doorRoute, state.hostname));
	for (const link of state.links) hosts.push(routeHost(link.route, state.hostname));
	return hosts;
}

/** The door's stored state, and the host names Pi Roam's HTTP admission follows from it. */
export const TunnelStore = roamPlugin.local("tunnel-state", {
	version: 1,
	params: {},
	members: {
		/** The host names Pi Roam admits while the door is open. */
		hosts: arr(str()),
		/** The door's stored state. */
		get: method(obj({}), TunnelDoor),
		/** Replaces the door's stored state (the one writer). Answers nothing. */
		set: method(obj({ state: TunnelDoor }), nul()),
	},
});

/** Whether two stored door states are the same (so a store write can be skipped). */
function sameDoorState(a: TunnelDoorData, b: TunnelDoorData): boolean {
	if (
		a.hostname !== b.hostname ||
		a.doorRoute !== b.doorRoute ||
		a.startedAt !== b.startedAt ||
		a.expiresAt !== b.expiresAt ||
		a.error !== b.error ||
		String(a.doorLink) !== String(b.doorLink) ||
		a.links.length !== b.links.length ||
		a.revoked.length !== b.revoked.length
	)
		return false;
	for (let i = 0; i < a.links.length; i++) {
		const x = a.links[i];
		const y = b.links[i];
		if (x.route !== y.route || String(x.link) !== String(y.link) || x.url !== y.url) return false;
	}
	for (let i = 0; i < a.revoked.length; i++) {
		const x = a.revoked[i];
		const y = b.revoked[i];
		if (String(x.link) !== String(y.link) || x.route !== y.route || x.at !== y.at) return false;
	}
	return true;
}

/** Serves `TunnelStore` on `host`. */
export function serveTunnelStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TunnelStore, (_params, self) => {
		const tunnel = self.document(TunnelDoc);
		const hosts: Watchable<string[]> = self.derive([tunnel], ([state]) => tunnelHostsOf(state));
		return {
			hosts,
			get: async () => tunnel.value,
			set: async ({ state }, ctx) => {
				if (sameDoorState(tunnel.value, state)) return null;
				await tunnel.change((draft) => {
					draft.hostname = state.hostname;
					draft.doorRoute = state.doorRoute;
					draft.doorLink = state.doorLink;
					draft.startedAt = state.startedAt;
					draft.expiresAt = state.expiresAt;
					draft.links = state.links.map((link) => ({ route: link.route, link: link.link, url: link.url }));
					draft.revoked = state.revoked.map((row) => ({ link: row.link, route: row.route, at: row.at }));
					draft.error = state.error;
				}, ctx);
				return null;
			},
		};
	});
}
