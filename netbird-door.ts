// The NetBird door: Pi Roam answering on this Pi's own NetBird address. NetBird gives its peer addresses no TLS of
// their own, and Pi Roam's page needs a secure context, so the door terminates TLS itself with a self-signed
// certificate the plugin makes once per address — `openssl req -x509` into the plugin's cache, the address in the
// certificate's SAN — and forwards every byte it decrypts to Pi Roam's own listener on loopback: a raw TCP pipe with
// no ALPN advertised (browsers speak HTTP/1.1), so WebSocket upgrades and the Host header pass through untouched.
// The host names Pi Roam's HTTP admission follows while the door is open are served beside it (NetbirdDoorStore).
// Server code only: it checks no caller (the access kind's control tick decides who reaches it).

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import {
	arr,
	type Ctx,
	type FacetHost,
	int,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	type Static,
	str,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { Http } from "@earendil-works/pi-roam/v1/server";
import { roamPlugin } from "./plugin.ts";

// --- The door itself --------------------------------------------------------

/** The plugin's cache root: `$TAILSCALE_ROAM_CACHE` when set (tests), else `~/.cache/pi-tailscale-roam`. */
function cacheRoot(): string {
	const set = process.env.TAILSCALE_ROAM_CACHE;
	return set !== undefined && set !== "" ? set : join(homedir(), ".cache", "pi-tailscale-roam");
}

/** The door's own corner of the cache: its certificate, its key, and the address both were made for. */
function doorDir(): string {
	return join(cacheRoot(), "netbird-door");
}

/** The door's state, as the contract's NetBird part carries it. */
export type NetbirdDoorState = {
	readonly open: boolean;
	readonly origin: string;
	readonly error: string;
};

/** Whether the door is open, on what, and what its own address is; `undefined` while closed. */
let bound: { readonly address: string; readonly port: number } | undefined;
let origin = "";
let failure = "";
/** The door's TLS listener; `undefined` while closed. */
let listener: tls.Server | undefined;
/** Every socket of the door (its TLS sides and their loopback pipes), destroyed on close. */
const sockets = new Set<net.Socket>();

/** The door's state now: open with its origin, or closed with the plain sentence of why it could not open. */
export function netbirdDoorState(): NetbirdDoorState {
	return bound === undefined ? { open: false, origin: "", error: failure } : { open: true, origin, error: "" };
}

/** One door step at a time: an open while another runs would double-bind the address. */
let flight: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(step: () => Promise<T>): Promise<T> {
	const next = flight.then(step, step);
	flight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

/** The certificate for `address`, made with openssl when missing or made for another address. */
async function doorCert(address: string): Promise<{ readonly key: string; readonly cert: string }> {
	const dir = doorDir();
	const keyPath = join(dir, "key.pem");
	const certPath = join(dir, "cert.pem");
	const metaPath = join(dir, "meta.json");
	let madeFor = "";
	try {
		const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { address?: unknown };
		if (typeof meta.address === "string") madeFor = meta.address;
	} catch {
		// No meta yet: the certificate is made below.
	}
	if (madeFor === address && existsSync(keyPath) && existsSync(certPath)) {
		try {
			return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
		} catch {
			// Unreadable files are remade below.
		}
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	rmSync(keyPath, { force: true });
	rmSync(certPath, { force: true });
	await new Promise<void>((resolve, reject) => {
		execFile(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certPath,
				"-days",
				"3650",
				"-subj",
				"/CN=Pi Roam NetBird",
				"-addext",
				`subjectAltName=IP:${address}`,
			],
			{ timeout: 60_000 },
			(error) => {
				if (error !== null) reject(error);
				else resolve();
			},
		);
	});
	try {
		chmodSync(keyPath, 0o600);
	} catch {
		// The file exists; openssl wrote it private (0600) itself.
	}
	writeFileSync(metaPath, `${JSON.stringify({ address }, null, "\t")}\n`, { mode: 0o600 });
	return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
}

/** Why something failed, in one plain line. */
function plainWords(failure: unknown): string {
	const error = failure instanceof Error ? failure : undefined;
	const code = (failure as NodeJS.ErrnoException | undefined)?.code;
	const message = error !== undefined ? error.message : String(failure ?? "it failed");
	return `${code !== undefined ? `${code}: ` : ""}${message}`.slice(0, 300);
}

/** Closes the door and remembers `why` it could not be open. This runs inside the one-at-a-time step, so the close
 *  must be the direct one — the queued public close would wait on this very step, forever. */
async function couldNot(why: string): Promise<NetbirdDoorState> {
	await doClose(why);
	return netbirdDoorState();
}

/** Closes the door now: the listener, every socket of it; the state becomes closed (idempotent), remembering `why`
 *  ("" for a plain close) as the reason it could not be open. */
async function doClose(why = ""): Promise<void> {
	const had = listener;
	listener = undefined;
	bound = undefined;
	origin = "";
	failure = why;
	for (const socket of sockets) socket.destroy();
	sockets.clear();
	if (had !== undefined) {
		await new Promise<void>((resolve) => {
			had.close(() => resolve());
		});
	}
}

/** Closes the door now (idempotent; queued behind any open still running). */
export function closeNetbirdDoor(): Promise<void> {
	return oneAtATime(doClose);
}

/**
 * Opens the door on `address`:`port` (this Pi's NetBird address and the port Pi Roam listens on): TLS terminated
 * with the plugin's own certificate for that address, every decrypted byte piped to Pi Roam's listener on loopback.
 * Idempotent — the same address and port already listening answers the current state; a different one closes the
 * old door first. A listen failure (the address is not this machine's, the port is taken) comes back as the door's
 * plain `error`, never a thrown one.
 */
export function openNetbirdDoor(want: { readonly address: string; readonly port: number }): Promise<NetbirdDoorState> {
	return oneAtATime(async () => {
		if (bound !== undefined && bound.address === want.address && bound.port === want.port) {
			return netbirdDoorState();
		}
		await doClose();
		let pair: { readonly key: string; readonly cert: string };
		try {
			pair = await doorCert(want.address);
		} catch (problem) {
			return await couldNot(`the NetBird door's certificate could not be made: ${plainWords(problem)}`);
		}
		let made: tls.Server;
		let listened: true | Error;
		try {
			made = tls.createServer({ key: pair.key, cert: pair.cert }, (outer) => {
				const inner = net.connect(want.port, "127.0.0.1");
				sockets.add(outer);
				sockets.add(inner);
				outer.on("close", () => sockets.delete(outer));
				inner.on("close", () => sockets.delete(inner));
				// Either side failing ends both: a browser closed mid-handshake, a connection refused behind us.
				outer.on("error", () => {
					outer.destroy();
					inner.destroy();
				});
				inner.on("error", () => {
					outer.destroy();
					inner.destroy();
				});
				outer.pipe(inner);
				inner.pipe(outer);
			});
			listened = await new Promise<true | Error>((resolve) => {
				const onListen = () => {
					made.off("error", onFail);
					resolve(true);
				};
				const onFail = (error: Error) => {
					made.off("listening", onListen);
					resolve(error);
				};
				made.once("listening", onListen);
				made.once("error", onFail);
				made.listen(want.port, want.address);
			});
		} catch (problem) {
			// A certificate pair the files hold but TLS cannot use, say: a plain sentence, never a thrown one.
			return await couldNot(
				`the NetBird door could not listen on ${want.address}:${want.port}: ${plainWords(problem)}`,
			);
		}
		if (listened !== true) {
			const why = listened instanceof Error ? listened : new Error("the address would not listen");
			return await couldNot(`the NetBird door could not listen on ${want.address}:${want.port}: ${plainWords(why)}`);
		}
		// A listener that dies of itself (its socket taken away) closes the door, remembering why; nothing may crash
		// the server for it. The queued close checks it is still this listener: one queued by an old door must not
		// close a door opened since.
		made.on("error", (error) => {
			void oneAtATime(async () => {
				if (listener === made) await doClose(`the NetBird door closed: ${plainWords(error)}`);
			}).catch(() => {});
		});
		made.unref();
		listener = made;
		bound = { address: want.address, port: want.port };
		origin = `https://${want.address}:${want.port}`;
		failure = "";
		return netbirdDoorState();
	});
}

// --- The admitted host ------------------------------------------------------

/** Where the door stands, as the store keeps it: the address and port it admits (`""`/`0` while closed). */
export const NetbirdDoorHosts = obj({
	/** The NetBird address the door listens on; `""` while closed. */
	address: str(),
	/** The port the door forwards to Pi Roam on loopback; `0` while closed. */
	port: int(),
});
export type NetbirdDoorHostsData = Static<typeof NetbirdDoorHosts>;

/** The door's stored place, one singleton document, so the host it admits survives a restart's first read. */
export const NetbirdDoorDoc = roamPlugin.document("netbird-door", {
	schema: NetbirdDoorHosts,
	version: 1,
	persist: true,
	checkpointWhen: () => true,
	initial: (): NetbirdDoorHostsData => ({ address: "", port: 0 }),
});

/**
 * The door's stored place, and the host name Pi Roam's HTTP admission follows from it: `address:port` while the door
 * is open (a Host neither loopback nor contributed is refused), none while it is closed.
 */
export const NetbirdDoorStore = roamPlugin.local("netbird-door-hosts", {
	version: 1,
	params: {},
	members: {
		/** The host names Pi Roam admits while the door is open. */
		hosts: arr(str()),
		/** Where the door stands (its address and port; empty while closed). */
		get: method(obj({}), NetbirdDoorHosts),
		/** Replaces where the door stands (the one writer). Answers nothing. */
		set: method(obj({ state: NetbirdDoorHosts }), nul()),
	},
});

/** Serves `NetbirdDoorStore` on `host`, contributing the host it admits to Pi Roam's HTTP admission; `live`, when
 *  given, runs once the store is live (the load-time reconcile of the door itself). */
export function serveNetbirdDoorStore(
	host: FacetHost<PiRoamPrincipal>,
	live?: (ctx: Ctx<PiRoamPrincipal>) => Promise<void>,
): void {
	host.serve(NetbirdDoorStore, (_params, self) => {
		const door = self.document(NetbirdDoorDoc);
		const hosts: Watchable<string[]> = self.derive([door], ([state]) =>
			state.address !== "" ? [`${state.address}:${state.port}`] : [],
		);
		// Pi Roam refuses a Host name no plugin admits: this Pi's NetBird address is admitted while the door is open.
		self.contribute(
			Http,
			self.derive([hosts], ([admitted]) => ({ hosts: admitted })),
		);
		if (live !== undefined) {
			self.onLive(async (ctx) => {
				await live(ctx);
			});
		}
		return {
			hosts,
			get: async () => door.value,
			set: async ({ state }, ctx) => {
				await door.change((draft) => {
					draft.address = state.address;
					draft.port = state.port;
				}, ctx);
				return null;
			},
		};
	});
}
