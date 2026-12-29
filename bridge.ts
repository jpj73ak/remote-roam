// The tailcat bridge: one person, no account, no public door — `tailcat serve` sharing this Pi's own port behind a
// single-use tailcat address (a `tc…` string carrying an ephemeral WireGuard key and a pre-shared key). The child
// process is the bridge: it closes of itself after its time, dies with Pi Roam's shutdown, and its address dies with
// it — `--key=new` always, never a saved key. Server code only: it checks no caller (the access kind's control tick
// decides who reaches it).

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cacheRoot } from "./cache.ts";
import type { BridgeLogEntryData } from "./contract.ts";

/** The plugin's own cache folder (the funnel's marker lives here too). */
function cacheDir(): string {
	return cacheRoot();
}

/** This plugin's own copy of the tailcat binary: where one is put, the fallback when none is on PATH. */
function binCopy(): string {
	return join(cacheDir(), "tailcat");
}

/** The bridge the plugin started and when it closes: its memory across a reload or crash of Pi Roam. */
function markerPath(): string {
	return join(cacheDir(), "bridge.json");
}
/** How long `tailcat serve` may take to print its address. */
const START_TIMEOUT_MS = 20_000;
/** Access-log lines kept. */
const LOG_KEPT = 20;

/** A bridge run as this process keeps it. */
type Run = {
	readonly child: ChildProcess;
	readonly intendedFor: string;
	readonly address: string;
	readonly expiresAt: number;
	readonly command: string;
	readonly log: BridgeLogEntryData[];
};

let current: Run | undefined;
let timer: NodeJS.Timeout | undefined;
/** Node timers hold at most this many milliseconds (~24.8 days); longer waits re-arm in steps. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Why the last bridge stopped of itself (the child died before its time); `null` after a clean stop or start. */
let lastError: string | null = null;

/** What the bridge is doing now, as the panel and the tools read it (no QR here: the server adds that). */
export type BridgeReading = {
	readonly on: boolean;
	readonly intendedFor: string;
	readonly address: string;
	readonly expiresAt: number | null;
	readonly command: string;
	readonly log: BridgeLogEntryData[];
	readonly error: string | null;
};

/** Where `tailcat` is: `$TAILCAT_BIN`, this plugin's copy in its cache, or on PATH; `undefined` when nowhere. */
export function tailcatBin(): string | undefined {
	const set = process.env.TAILCAT_BIN;
	if (set !== undefined && set !== "" && existsSync(set)) return set;
	if (existsSync(binCopy())) return binCopy();
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (dir === "") continue;
		const candidate = join(dir, "tailcat");
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

/** What a guest runs to open this Pi through the bridge. */
export function guestCommand(address: string, port: number): string {
	return `tailcat forward --open-browser ${address} 0:${port}`;
}

function writeMarker(pid: number | undefined, address: string, expiresAt: number): void {
	try {
		mkdirSync(cacheDir(), { recursive: true });
		writeFileSync(markerPath(), JSON.stringify({ pid: pid ?? 0, address, expiresAt }), { mode: 0o600 });
	} catch {
		// No marker then: the in-process timer still closes the bridge.
	}
}

function clearMarker(): void {
	try {
		rmSync(markerPath(), { force: true });
	} catch {
		// gone already
	}
}

function disarm(): void {
	if (timer !== undefined) {
		clearTimeout(timer);
		timer = undefined;
	}
}

/** Stops the bridge now: the child ends (SIGTERM), and its address dies with it. Safe to repeat. */
export function stopBridge(): void {
	disarm();
	const run = current;
	current = undefined;
	clearMarker();
	if (run !== undefined) {
		try {
			run.child.kill("SIGTERM");
		} catch {
			// already gone
		}
	}
}

/** The bridge's state now. */
export function readBridge(): BridgeReading {
	const run = current;
	if (run === undefined) {
		return { on: false, intendedFor: "", address: "", expiresAt: null, command: "", log: [], error: lastError };
	}
	return {
		on: true,
		intendedFor: run.intendedFor,
		address: run.address,
		expiresAt: run.expiresAt,
		command: run.command,
		log: [...run.log],
		error: null,
	};
}

/**
 * Starts the bridge: `tailcat serve --json --key=new --log <port>` (an ephemeral key always, never a saved one),
 * waits for its address on stdout (`{"listenAddr":"tc…"}`), keeps the `[peer]`/`[conn]` access-log lines from
 * stderr, and arms its closing time. A bridge already running is stopped first: every run gets a fresh address.
 */
export async function startBridge(port: number, durationMs: number, intendedFor = ""): Promise<BridgeReading> {
	const bin = tailcatBin();
	if (bin === undefined) {
		throw new Error(`tailcat is not installed: put the \`tailcat\` binary on PATH or in ${binCopy()}`);
	}
	stopBridge();
	const child = spawn(bin, ["serve", "--json", "--key=new", "--log", String(port)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	const log: BridgeLogEntryData[] = [];
	let errText = "";
	let started = false;
	let address: string;
	try {
		address = await new Promise<string>((resolve, reject) => {
			let out = "";
			const timeout = setTimeout(() => {
				reject(new Error(`tailcat gave no address in ${Math.round(START_TIMEOUT_MS / 1000)} s`));
			}, START_TIMEOUT_MS);
			const fail = (error: Error) => {
				clearTimeout(timeout);
				reject(error);
			};
			child.on("error", (error) => fail(error));
			child.on("exit", (code, signal) => {
				if (started) return;
				fail(
					new Error(
						`tailcat exited before it was listening (${signal ?? code})${errText === "" ? "" : `: ${errText.slice(0, 200)}`}`,
					),
				);
			});
			child.stdout?.on("data", (chunk: Buffer) => {
				out += String(chunk);
				const found = /"listenAddr"\s*:\s*"([^"]+)"/.exec(out);
				if (found === null || started) return;
				started = true;
				clearTimeout(timeout);
				resolve(found[1]);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				for (const raw of String(chunk).split("\n")) {
					const line = raw.trim();
					if (line === "") continue;
					// The access log: `[peer] allowed key=…`, `[conn] open … via=derp:…`. The startup notes are not.
					if (line.startsWith("[")) {
						const at = Date.now();
						const kind = line.startsWith("[peer]") ? "peer" : line.startsWith("[conn]") ? "conn" : "other";
						const text = kind === "other" ? line : line.slice(6).trim();
						log.push({ at, kind, text });
						if (log.length > LOG_KEPT) log.shift();
					} else if (errText.length < 600) {
						errText += `${line} `;
					}
				}
			});
		});
	} catch (error) {
		try {
			child.kill("SIGTERM");
		} catch {
			// gone
		}
		throw error;
	}
	const expiresAt = Date.now() + durationMs;
	const run: Run = { child, intendedFor, address, expiresAt, command: guestCommand(address, port), log };
	current = run;
	lastError = null;
	// Its own time ends it (the dead-man's switch). An exit before that is the child failing: said, not swallowed.
	disarm();
	const arm = () => {
		if (current !== run) return;
		const left = expiresAt - Date.now();
		if (left <= 0) {
			timer = undefined;
			stopBridge();
			return;
		}
		timer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
	};
	arm();
	child.on("exit", (code, signal) => {
		if (current !== run) return;
		current = undefined;
		disarm();
		clearMarker();
		lastError = `tailcat stopped before its time (${signal ?? code})`;
	});
	writeMarker(child.pid, address, expiresAt);
	return readBridge();
}

/**
 * On load: a bridge left by an earlier process (a reload of the plugin, a crash) is ended here and its marker
 * cleared — the address must not outlive the Pi Roam that gave it out. Only a process whose command line says
 * `tailcat` is signalled: a pid that was reused by something else is left alone.
 */
export function killStaleBridge(): void {
	try {
		const json = JSON.parse(readFileSync(markerPath(), "utf8")) as { pid?: unknown };
		const pid = typeof json.pid === "number" && Number.isFinite(json.pid) ? json.pid : 0;
		if (pid > 0) {
			try {
				const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
				if (cmdline.includes("tailcat")) process.kill(pid, "SIGTERM");
			} catch {
				// gone, or not a process of ours to end
			}
		}
	} catch {
		// no marker
	}
	clearMarker();
}
