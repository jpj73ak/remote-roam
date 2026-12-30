// The tailcat bridge: one person, no account, no public door — `tailcat serve` sharing this Pi's own port behind a
// single-use tailcat address (a `tc…` string carrying an ephemeral WireGuard key and a pre-shared key). The child
// process is the bridge: it closes of itself after its time, dies with Pi Roam's shutdown, and its address dies with
// it — `--key=new` always, never a saved key. Server code only: it checks no caller (the access kind's control tick
// decides who reaches it).

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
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
/** Access-log lines kept (the contract allows 30). */
const LOG_KEPT = 30;

/** A bridge run as this process keeps it. */
type Run = {
	readonly child: ChildProcess;
	readonly pid: number;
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
/** One bridge start at a time: a concurrent start waits for the one before it (which stops its child). */
let flight: Promise<unknown> = Promise.resolve();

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

/** The marker's shape: the child's pid and binary (its identity), its address, and when it closes. */
type Marker = { readonly pid: number; readonly bin: string; readonly address: string; readonly expiresAt: number };

function readMarker(): Partial<Marker> | undefined {
	try {
		const json = JSON.parse(readFileSync(markerPath(), "utf8")) as Record<string, unknown>;
		return {
			pid: typeof json.pid === "number" && Number.isFinite(json.pid) ? json.pid : 0,
			bin: typeof json.bin === "string" ? json.bin : "",
			address: typeof json.address === "string" ? json.address : "",
			expiresAt: typeof json.expiresAt === "number" && Number.isFinite(json.expiresAt) ? json.expiresAt : 0,
		};
	} catch {
		return undefined;
	}
}

function writeMarker(run: {
	readonly pid: number;
	readonly bin: string;
	readonly address: string;
	readonly expiresAt: number;
}): void {
	try {
		mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
		try {
			chmodSync(cacheDir(), 0o700);
		} catch {
			// Not ours to chmod (a mount point, say).
		}
		const marker: Marker = {
			pid: run.pid,
			bin: run.bin,
			address: run.address,
			expiresAt: run.expiresAt,
		};
		writeFileSync(markerPath(), JSON.stringify(marker), { mode: 0o600 });
	} catch {
		// No marker then: the in-process timer still closes the bridge.
	}
}

/**
 * Takes the marker away. Given `pid`, only when the marker is that run's: a reloaded module's old exit handler must
 * never delete the marker of the bridge a newer module instance started.
 */
function clearMarker(pid?: number): void {
	if (pid !== undefined) {
		const marker = readMarker();
		if (marker !== undefined && marker.pid !== 0 && marker.pid !== pid) return;
	}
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
	if (run !== undefined) {
		clearMarker(run.pid);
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
 * One start at a time: a concurrent start waits for the one before it.
 */
export function startBridge(port: number, durationMs: number, intendedFor = ""): Promise<BridgeReading> {
	const next = flight.then(
		() => startBridgeAt(port, durationMs, intendedFor),
		() => startBridgeAt(port, durationMs, intendedFor),
	);
	flight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

async function startBridgeAt(port: number, durationMs: number, intendedFor: string): Promise<BridgeReading> {
	const bin = tailcatBin();
	if (bin === undefined) {
		throw new Error(`tailcat is not installed: put the \`tailcat\` binary on PATH or in ${binCopy()}`);
	}
	stopBridge();
	const child = spawn(bin, ["serve", "--json", "--key=new", "--log", String(port)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	// Decode once: a multi-byte character split across chunks is kept whole, and chunks are strings.
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	const log: BridgeLogEntryData[] = [];
	let errText = "";
	let errBuf = "";
	let started = false;
	const keepLogLine = (raw: string): void => {
		const line = raw.trim();
		if (line === "") return;
		// The access log: `[peer] allowed key=…`, `[conn] open … via=derp:…`. The startup notes are not.
		if (line.startsWith("[")) {
			const kind = line.startsWith("[peer]") ? "peer" : line.startsWith("[conn]") ? "conn" : "other";
			const text = kind === "other" ? line : line.slice(6).trim();
			// The contract's log entry text is at most 600 characters.
			log.push({ at: Date.now(), kind, text: text.slice(0, 600) });
			if (log.length > LOG_KEPT) log.shift();
		} else if (errText.length < 600) {
			const room = 600 - errText.length;
			errText += `${line.slice(0, Math.max(0, room - 1))} `;
		}
	};
	const processErr = (chunk: string): void => {
		// Lines arrive in pieces: keep the partial trailing line for the next chunk (or the exit flush).
		errBuf += chunk;
		const lines = errBuf.split("\n");
		errBuf = lines.pop() ?? "";
		for (const line of lines) keepLogLine(line);
		if (errBuf.length > 2048) errBuf = errBuf.slice(-2048);
	};
	let address: string;
	try {
		address = await new Promise<string>((resolveAddress, rejectAddress) => {
			let out = "";
			let settled = false;
			const timeout = setTimeout(() => {
				fail(new Error(`tailcat gave no address in ${Math.round(START_TIMEOUT_MS / 1000)} s`));
			}, START_TIMEOUT_MS);
			timeout.unref?.();
			function onStdout(chunk: string): void {
				if (settled || started) return;
				// While waiting for the address only, and bounded: nothing accumulates past resolution.
				out = (out + chunk).slice(-8192);
				const found = /"listenAddr"\s*:\s*"([^"]+)"/.exec(out);
				if (found === null) return;
				started = true;
				settled = true;
				clearTimeout(timeout);
				child.stdout?.off("data", onStdout);
				resolveAddress(found[1]);
			}
			function fail(error: Error): void {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				child.stdout?.off("data", onStdout);
				rejectAddress(error);
			}
			child.on("error", (error) => fail(error));
			child.on("exit", (code, signal) => {
				if (started) return;
				fail(
					new Error(
						`tailcat exited before it was listening (${signal ?? code})${errText === "" ? "" : `: ${errText.slice(0, 200)}`}`,
					),
				);
			});
			child.stdout?.on("data", onStdout);
			child.stderr?.on("data", processErr);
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
	const run: Run = {
		child,
		pid: child.pid ?? 0,
		intendedFor,
		address,
		expiresAt,
		command: guestCommand(address, port),
		log,
	};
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
		timer.unref?.();
	};
	arm();
	child.on("exit", (code, signal) => {
		if (errBuf !== "") {
			keepLogLine(errBuf);
			errBuf = "";
		}
		if (current !== run) return;
		current = undefined;
		disarm();
		clearMarker(run.pid);
		lastError = `tailcat stopped before its time (${signal ?? code})`;
	});
	child.on("error", (error) => {
		if (current !== run) return;
		current = undefined;
		disarm();
		clearMarker(run.pid);
		lastError = `tailcat failed: ${String(error.message ?? error).slice(0, 300)}`;
	});
	writeMarker({ pid: run.pid, bin: resolve(bin), address, expiresAt });
	return readBridge();
}

/** Whether `pid` is a running process. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A process's argv, from `/proc` (Linux) or `ps` (any platform with it); `undefined` when neither can say. */
function processArgv(pid: number): string[] | undefined {
	try {
		const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		if (raw !== "") {
			const parts = raw.split("\0").filter((part) => part !== "");
			if (parts.length > 0) return parts;
		}
	} catch {
		// No /proc (macOS, say), or the process is gone.
	}
	try {
		const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
			encoding: "utf8",
			timeout: 2_000,
		}).trim();
		if (out !== "") return out.split(/\s+/).filter((part) => part !== "");
	} catch {
		// No ps, or the process is gone.
	}
	return undefined;
}

/** Whether `argv` is a `tailcat serve` bridge: its executable (argv[0], or argv[1] under a shell script) is
 *  `tailcat` or this plugin's recorded binary, and it is a `serve` command. */
function looksLikeBridge(argv: readonly string[], bin: string): boolean {
	const head = argv.slice(0, 2);
	const exe =
		head.some((part) => basename(part) === "tailcat") ||
		(bin !== "" && head.some((part) => part === bin || resolve(part) === resolve(bin)));
	return exe && argv.includes("serve");
}

/**
 * On load: a bridge left by an earlier process (a reload of the plugin, a crash) is ended here and its marker
 * cleared — the address must not outlive the Pi Roam that gave it out. Only a process whose argv is this bridge
 * (`tailcat serve`, or the binary the marker names, serving) is signalled: a pid that was reused by something else
 * is left alone. When no process table can be read and the pid is alive, the marker is kept for a later run.
 */
export function killStaleBridge(): void {
	const marker = readMarker();
	if (marker === undefined) return;
	const pid = marker.pid ?? 0;
	const bin = marker.bin ?? "";
	let clear = true;
	if (pid > 0) {
		const argv = processArgv(pid);
		if (argv === undefined) {
			if (alive(pid)) clear = false;
		} else if (looksLikeBridge(argv, bin)) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// gone, or not ours to end
			}
		}
	}
	if (clear) clearMarker();
}
