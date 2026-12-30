// The NetBird door: Pi Roam answering on this Pi's own NetBird address. NetBird gives its peer addresses no TLS of
// their own, and Pi Roam's page needs a secure context, so the door terminates TLS itself: the plugin makes a local
// root CA once (`ca.pem`/`ca-key.pem` in its cache, so the owner can install one certificate per device) and a leaf
// certificate for the address signed by that CA, the address in the leaf's SAN; each byte it decrypts is forwarded
// to Pi Roam's own listener on loopback: a raw TCP pipe with no ALPN advertised (browsers speak HTTP/1.1), so
// WebSocket upgrades and the Host header pass through untouched. The host names Pi Roam's HTTP admission follows
// while the door is open are served beside it (NetbirdDoorStore). Server code only: it checks no caller (the access
// kind's control tick decides who reaches it).

import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as net from "node:net";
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
import { cacheRoot } from "./cache.ts";
import { roamPlugin } from "./plugin.ts";

// --- The door itself --------------------------------------------------------

/** The door's own corner of the cache: its certificate, its key, and the address both were made for. */
function doorDir(): string {
	return join(cacheRoot(), "netbird-door");
}

/** The door's state, as the contract's NetBird part carries it. */
export type NetbirdDoorVisit = {
	readonly at: number;
	readonly event: "open" | "close";
	readonly peer: string;
};

export type NetbirdDoorState = {
	readonly open: boolean;
	readonly origin: string;
	readonly error: string;
	readonly visits: NetbirdDoorVisit[];
	/** SHA-256 fingerprint of the local root CA (colon-separated uppercase hex); `""` while no CA exists yet. */
	readonly caFingerprint: string;
};

/** The door's working state, held on the global object under a well-known key. `pi-roam apply` reloads this
 *  plugin by loading fresh module instances into the same server process, and a listener opened by the previous
 *  instance stays bound to its socket across the reload: a fresh instance that tried to listen again would fail
 *  `EADDRINUSE` against its own orphan and withdraw the door's admitted host while the orphan kept serving.
 *  Sharing the state through the global object lets the reloaded instance adopt the listener it already has. */
type DoorWorking = {
	/** Where the door is open (this Pi's NetBird address and the port), `undefined` while closed. */
	bound: { readonly address: string; readonly port: number } | undefined;
	origin: string;
	failure: string;
	/** The door's TLS listener; `undefined` while closed — and while an orphaned previous instance holds the socket. */
	listener: tls.Server | undefined;
	/** Every socket of the door (its TLS sides and their loopback pipes), destroyed on close. */
	sockets: Set<net.Socket>;
	/** Recent connections through the door, newest last. */
	visits: NetbirdDoorVisit[];
	/** One door step at a time: an open while another runs would double-bind the address. */
	flight: Promise<unknown>;
};
const DOOR_STATE_KEY = Symbol.for("remote.roam.netbird-door");
const doorGlobals = globalThis as unknown as Record<symbol, DoorWorking | undefined>;

/** Process-wide registry of the TLS listeners this module opened, keyed by `<address>:<port>` and shared through
 *  the global object like the door state above. An `apply` reload's fresh instance can recognise an orphaned
 *  listener of this plugin by this registry even where the OS probe below cannot (macOS has no `/proc`, and
 *  `ownProcessListens` reads only IPv4). Repaired on reload: a non-Map, non-listener or non-listening entry is
 *  dropped. */
const DOOR_LISTENERS_KEY = Symbol.for("remote.roam.netbird-door.listeners");
const doorListenerGlobals = globalThis as unknown as Record<symbol, Map<string, tls.Server> | undefined>;

function listenerKey(want: { readonly address: string; readonly port: number }): string {
	return `${want.address}:${want.port}`;
}

/** The shared listener registry, made when absent and repaired field by field when an older module instance stored
 *  something else. */
function sharedDoorListeners(): Map<string, tls.Server> {
	const existing = doorListenerGlobals[DOOR_LISTENERS_KEY];
	const map = existing instanceof Map ? existing : new Map<string, tls.Server>();
	for (const [key, server] of map) {
		if (!(server instanceof tls.Server) || !server.listening) map.delete(key);
	}
	if (map !== existing) doorListenerGlobals[DOOR_LISTENERS_KEY] = map;
	return map;
}
const DOOR_LISTENERS: Map<string, tls.Server> = sharedDoorListeners();

/** The shared door state: adopted when present (a reload shares it), repaired field by field when an older
 *  module instance stored only part of its shape. */
function sharedDoorState(): DoorWorking {
	const existing = doorGlobals[DOOR_STATE_KEY];
	if (existing !== undefined) {
		const sockets = existing.sockets instanceof Set ? existing.sockets : new Set<net.Socket>();
		const visits = Array.isArray(existing.visits) ? existing.visits : [];
		const flight = typeof existing.flight?.then === "function" ? existing.flight : Promise.resolve();
		existing.sockets = sockets;
		existing.visits = visits;
		existing.flight = flight;
		if (typeof existing.origin !== "string") existing.origin = "";
		if (typeof existing.failure !== "string") existing.failure = "";
		return existing;
	}
	const fresh: DoorWorking = {
		bound: undefined,
		origin: "",
		failure: "",
		listener: undefined,
		sockets: new Set<net.Socket>(),
		visits: [],
		flight: Promise.resolve(),
	};
	doorGlobals[DOOR_STATE_KEY] = fresh;
	return fresh;
}
const W: DoorWorking = sharedDoorState();

/** Notes one connection event of the door's log (the newest 40 are kept). */
function recordVisit(event: "open" | "close", peer: string): void {
	W.visits.push({ at: Date.now(), event, peer });
	while (W.visits.length > 40) W.visits.shift();
}

/** The door's state now: open with its origin, or closed with the plain sentence of why it could not open; the
 *  current local root CA's fingerprint beside it (non-empty while closed too, once the CA has been made). */
export function netbirdDoorState(): NetbirdDoorState {
	const caFingerprint = netbirdDoorCaFingerprint();
	return W.bound === undefined
		? { open: false, origin: "", error: W.failure, visits: [], caFingerprint }
		: { open: true, origin: W.origin, error: "", visits: [...W.visits], caFingerprint };
}

/** One door step at a time: an open while another runs would double-bind the address. */
function oneAtATime<T>(step: () => Promise<T>): Promise<T> {
	const next = W.flight.then(step, step);
	W.flight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

// --- The door's local root CA and leaf --------------------------------------

const CA_CERT_FILE = "ca.pem";
const CA_KEY_FILE = "ca-key.pem";
const CA_SERIAL_FILE = "ca.srl";
const LEAF_CERT_FILE = "cert.pem";
const LEAF_KEY_FILE = "key.pem";
const META_FILE = "meta.json";
/** The CA lives about ten years; the leaf about thirteen months, renewed with a month still to spare. */
const CA_DAYS = 3650;
const LEAF_DAYS = 397;
const LEAF_RENEW_DAYS = 30;
const DAY_MS = 86_400_000;

/** Runs openssl with `args`, resolving once it exits successfully. */
function openssl(args: readonly string[]): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		execFile("openssl", args, { timeout: 60_000 }, (error) => {
			if (error !== null) reject(error);
			else resolve();
		});
	});
}

/** Whether `address` is a bare IP address safe to write into the openssl ext file: valid per `net.isIP`, with no
 *  whitespace or control characters. */
function usableAddress(address: string): boolean {
	if (net.isIP(address) === 0) return false;
	for (const ch of address) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f) return false;
	}
	return true;
}

/** The door's CA, validated from the cache, or made fresh when missing, corrupt or unusable (for example expired). */
async function doorCa(dir: string): Promise<{ readonly cert: X509Certificate; readonly certPem: string }> {
	const certPath = join(dir, CA_CERT_FILE);
	const keyPath = join(dir, CA_KEY_FILE);
	try {
		const certPem = readFileSync(certPath, "utf8");
		const keyPem = readFileSync(keyPath, "utf8");
		const cert = new X509Certificate(certPem);
		const key = createPrivateKey(keyPem);
		if (cert.ca && cert.checkPrivateKey(key) && new Date(cert.validTo).getTime() > Date.now() + DAY_MS) {
			return { cert, certPem };
		}
	} catch {
		// Missing, unreadable or unusable CA files are remade below.
	}
	rmSync(certPath, { force: true });
	rmSync(keyPath, { force: true });
	rmSync(join(dir, CA_SERIAL_FILE), { force: true });
	await openssl([
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-sha256",
		"-keyout",
		keyPath,
		"-out",
		certPath,
		"-days",
		String(CA_DAYS),
		"-subj",
		"/CN=Pi Roam Remote Roam Local CA",
		"-addext",
		"basicConstraints=critical,CA:TRUE",
		"-addext",
		"keyUsage=critical,keyCertSign,cRLSign",
	]);
	try {
		chmodSync(keyPath, 0o600);
	} catch {
		// The file exists; openssl wrote it private (0600) itself.
	}
	const certPem = readFileSync(certPath, "utf8");
	return { cert: new X509Certificate(certPem), certPem };
}

/** Whether the leaf certificate `certPem` with key `keyPem` is usable for `address` under `ca`: signed by the CA,
 *  its private key matching, not near expiry, and its SAN covering the address. */
function leafUsable(certPem: string, keyPem: string, ca: X509Certificate, address: string): boolean {
	try {
		const cert = new X509Certificate(certPem);
		const key = createPrivateKey(keyPem);
		if (!cert.verify(ca.publicKey)) return false;
		if (!cert.checkPrivateKey(key)) return false;
		const now = Date.now();
		if (new Date(cert.validTo).getTime() - now < LEAF_RENEW_DAYS * DAY_MS) return false;
		if (new Date(cert.validFrom).getTime() > now + 60_000) return false;
		const san = cert.subjectAltName ?? "";
		return san.split(", ").some((entry) => entry === `IP Address:${address}`);
	} catch {
		return false;
	}
}

/** Issues a fresh leaf key and certificate for `address`, signed by the CA files in `dir`. Temporary CSR and ext
 *  files are removed again whether signing succeeds or fails. */
async function issueLeaf(dir: string, address: string): Promise<void> {
	const keyPath = join(dir, LEAF_KEY_FILE);
	const certPath = join(dir, LEAF_CERT_FILE);
	const caCertPath = join(dir, CA_CERT_FILE);
	const caKeyPath = join(dir, CA_KEY_FILE);
	const serialPath = join(dir, CA_SERIAL_FILE);
	const csrPath = join(dir, `leaf-${process.pid}.csr`);
	const extPath = join(dir, `leaf-${process.pid}.ext`);
	rmSync(keyPath, { force: true });
	rmSync(certPath, { force: true });
	rmSync(csrPath, { force: true });
	rmSync(extPath, { force: true });
	try {
		writeFileSync(
			extPath,
			`subjectAltName=IP:${address}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`,
			{ mode: 0o600 },
		);
		await openssl([
			"req",
			"-new",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			csrPath,
			"-subj",
			"/CN=Pi Roam NetBird",
		]);
		await openssl([
			"x509",
			"-req",
			"-in",
			csrPath,
			"-CA",
			caCertPath,
			"-CAkey",
			caKeyPath,
			"-CAcreateserial",
			"-CAserial",
			serialPath,
			"-days",
			String(LEAF_DAYS),
			"-sha256",
			"-out",
			certPath,
			"-extfile",
			extPath,
		]);
	} finally {
		rmSync(csrPath, { force: true });
		rmSync(extPath, { force: true });
	}
	try {
		chmodSync(keyPath, 0o600);
	} catch {
		// The file exists; openssl wrote it private (0600) itself.
	}
}

/** The leaf certificate for `address`, its key and the CA PEM: the CA is made once and reused across addresses and
 *  renewals; the leaf is issued with openssl when missing, corrupt, made for another address, signed by another
 *  CA (an old self-signed leaf), near expiry or not covering the address. */
async function doorCert(
	address: string,
): Promise<{ readonly key: string; readonly cert: string; readonly ca: string }> {
	if (!usableAddress(address)) throw new Error(`not a usable IP address: ${JSON.stringify(address)}`);
	const dir = doorDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// The directory exists; leave its mode alone if it cannot be changed.
	}
	const ca = await doorCa(dir);
	const keyPath = join(dir, LEAF_KEY_FILE);
	const certPath = join(dir, LEAF_CERT_FILE);
	const metaPath = join(dir, META_FILE);
	let madeFor = "";
	try {
		const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { address?: unknown };
		if (typeof meta.address === "string") madeFor = meta.address;
	} catch {
		// No meta yet: the certificate is made below.
	}
	if (madeFor === address && existsSync(keyPath) && existsSync(certPath)) {
		try {
			const key = readFileSync(keyPath, "utf8");
			const cert = readFileSync(certPath, "utf8");
			if (leafUsable(cert, key, ca.cert, address)) return { key, cert, ca: ca.certPem };
		} catch {
			// Unreadable or unusable files are remade below.
		}
	}
	await issueLeaf(dir, address);
	writeFileSync(metaPath, `${JSON.stringify({ address }, null, "\t")}\n`, { mode: 0o600 });
	return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8"), ca: ca.certPem };
}

/** The cached local root CA certificate and its parsed form, or `undefined` while it has not been made, cannot be
 *  read or is not a certificate. Read-only: it never makes or changes anything. */
function doorCaCached(): { readonly pem: string; readonly cert: X509Certificate } | undefined {
	try {
		const pem = readFileSync(join(doorDir(), CA_CERT_FILE), "utf8");
		return { pem, cert: new X509Certificate(pem) };
	} catch {
		return undefined;
	}
}

/** The door's local root CA certificate PEM, for the owner to install on their devices, or `undefined` while it has
 *  not been made or cannot be read. Read-only: it never makes or changes anything. */
export function netbirdDoorCaPem(): string | undefined {
	return doorCaCached()?.pem;
}

/** The local root CA's SHA-256 fingerprint (colon-separated uppercase hex), or `""` while no valid CA is in the
 *  cache. Read-only and fast: never makes files and never throws. */
export function netbirdDoorCaFingerprint(): string {
	return doorCaCached()?.cert.fingerprint256 ?? "";
}

/** Node's TLS verification errors that mean a peer answered the handshake with a certificate other than this
 *  door's own (a self-signed or otherwise untrusted, expired, or misnamed one). */
const FOREIGN_CERT_CODES: ReadonlySet<string> = new Set([
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"CERT_UNTRUSTED",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
]);

/** Whoever is listening at `want` presents the leaf certificate `certPem` — this door's own, signed by `caPem`:
 *  `"ours"` on a fingerprint match, `"foreign"` when a TLS peer answers with a different certificate, and
 *  `"unreachable"` when no handshake completes at all (nothing there, or — as on this host's own NetBird
 *  address — no route back to ourselves). The handshake verifies the peer against this door's own CA (`ca`) and
 *  compares the leaf's fingerprint with it (`checkServerIdentity`): a foreign certificate fails verification instead
 *  of being accepted unverified. */
type DoorProbe = "ours" | "foreign" | "unreachable";
async function doorProbe(
	want: { readonly address: string; readonly port: number },
	certPem: string,
	caPem: string,
): Promise<DoorProbe> {
	let ours = "";
	try {
		ours = new X509Certificate(certPem).fingerprint256;
	} catch {
		return "unreachable";
	}
	if (ours === "") return "unreachable";
	return await new Promise<DoorProbe>((resolve) => {
		let otherCert = false;
		const socket = tls.connect({
			host: want.address,
			port: want.port,
			ca: caPem,
			checkServerIdentity: (_host, peer) => {
				if (peer.fingerprint256 === ours) return undefined;
				otherCert = true;
				return new Error("the peer presented another certificate");
			},
			timeout: 3_000,
		});
		const done = (answer: DoorProbe) => {
			socket.destroy();
			resolve(answer);
		};
		socket.once("secureConnect", () => done("ours"));
		socket.once("error", (error: NodeJS.ErrnoException) => {
			const code = error.code ?? "";
			done(otherCert || FOREIGN_CERT_CODES.has(code) ? "foreign" : "unreachable");
		});
		socket.once("timeout", () => done("unreachable"));
	});
}

/** Whether this very process holds the listening socket on `want` (Linux `/proc/net/tcp` + `/proc/self/fd`):
 *  true exactly for a listener a previous module instance of this plugin opened in this server process — the
 *  orphan an `apply` reload leaves behind. Another process's listener, or none, answers false. Linux only and
 *  IPv4 only; the shared listener registry covers macOS and IPv6 for listeners of this module. */
function ownProcessListens(want: { readonly address: string; readonly port: number }): boolean {
	try {
		const parts = want.address.split(".");
		if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part) || Number(part) > 255)) return false;
		// `/proc/net/tcp` writes the address little-endian hex (100.78.78.132 -> 844E4E64) and the port hex.
		const local = `${parts
			.map((part) => Number(part).toString(16).toUpperCase().padStart(2, "0"))
			.reverse()
			.join("")}:${want.port.toString(16).toUpperCase().padStart(4, "0")}`;
		let inode = "";
		for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n")) {
			const fields = line.trim().split(/\s+/);
			// sl, local_address, rem_address, st, ..., inode (10th column); state 0A is LISTEN.
			if (fields[1] === local && fields[3] === "0A") inode = fields[9] ?? "";
		}
		if (inode === "") return false;
		const wanted = `socket:[${inode}]`;
		return readdirSync("/proc/self/fd").some((fd) => {
			try {
				return readlinkSync(`/proc/self/fd/${fd}`) === wanted;
			} catch {
				return false;
			}
		});
	} catch {
		return false;
	}
}

/** Whether an `EADDRINUSE` listen failure on `want` may be adopted as this plugin's own orphaned listener: never
 *  when the peer presented a foreign certificate; when the probe reached it and saw our own certificate; or when
 *  the probe could not reach the address (a host cannot always reach its own NetBird address) and the listener is
 *  known to be this process's — registered by this module (any OS, IPv4 or IPv6) or bound in this process by the
 *  Linux `/proc` scan. Exported for a deterministic test of the decision. */
export function netbirdDoorAdoptable(
	probe: "ours" | "foreign" | "unreachable",
	code: string,
	registered: boolean,
	ownProcess: () => boolean,
): boolean {
	return code === "EADDRINUSE" && (probe === "ours" || (probe === "unreachable" && (registered || ownProcess())));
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
 *  ("" for a plain close) as the reason it could not be open. A listener this door opened leaves the shared
 *  registry; an adopted orphan (not ours to close) stays in it while it keeps listening. */
async function doClose(why = ""): Promise<void> {
	const had = W.listener;
	const bound = W.bound;
	W.listener = undefined;
	W.bound = undefined;
	W.origin = "";
	W.failure = why;
	for (const socket of W.sockets) socket.destroy();
	W.sockets.clear();
	if (had !== undefined) {
		if (bound !== undefined && DOOR_LISTENERS.get(listenerKey(bound)) === had)
			DOOR_LISTENERS.delete(listenerKey(bound));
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
		if (W.bound !== undefined && W.bound.address === want.address && W.bound.port === want.port) {
			return netbirdDoorState();
		}
		await doClose();
		W.visits = [];
		let pair: { readonly key: string; readonly cert: string; readonly ca: string };
		try {
			pair = await doorCert(want.address);
		} catch (problem) {
			return await couldNot(`the NetBird door's certificate could not be made: ${plainWords(problem)}`);
		}
		let made: tls.Server;
		let listened: true | Error;
		try {
			made = tls.createServer({ key: pair.key, cert: pair.cert }, (outer) => {
				// The secureConnection callback runs after the TLS handshake, so a failed handshake is not logged as open.
				const peer = (outer.remoteAddress ?? "").slice(0, 100);
				recordVisit("open", peer);
				const inner = net.connect(want.port, "127.0.0.1");
				W.sockets.add(outer);
				W.sockets.add(inner);
				// Either side closing ends the other too: `pipe` alone does not destroy its destination.
				outer.once("close", () => {
					W.sockets.delete(outer);
					inner.destroy();
					recordVisit("close", peer);
				});
				inner.once("close", () => {
					W.sockets.delete(inner);
					outer.destroy();
				});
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
			made.close(() => {});
			// The address is taken — by the orphan of a previous module instance of this very plugin, most likely
			// (an `apply` reload that predates the shared state above, or one in another realm). The door is
			// adopted — instead of failing against our own listener and withdrawing the host it admits — when the
			// listener answering there is ours: either it presents this door's own certificate, or (this host
			// cannot reach its own NetBird address to ask — the packets leave by the tunnel interface and are
			// dropped, though a peer connects fine) the listener is known to belong to this very process: it is in
			// the shared registry of listeners this module opened (any OS, IPv4 or IPv6) or, on Linux, its socket
			// is in `/proc`. A listener presenting a *foreign* certificate is never adopted. The socket stays with
			// the orphan (a later close clears the bound state and the admission; the socket dies with the server
			// process), so `listener` stays undefined.
			const probe = await doorProbe(want, pair.cert, pair.ca);
			const registered = DOOR_LISTENERS.has(listenerKey(want));
			const adoptable = netbirdDoorAdoptable(probe, (why as NodeJS.ErrnoException).code ?? "", registered, () =>
				ownProcessListens(want),
			);
			if (adoptable) {
				W.bound = { address: want.address, port: want.port };
				W.origin = `https://${want.address}:${want.port}`;
				W.failure = "";
				return netbirdDoorState();
			}
			return await couldNot(`the NetBird door could not listen on ${want.address}:${want.port}: ${plainWords(why)}`);
		}
		// A listener that dies of itself (its socket taken away) closes the door, remembering why; nothing may crash
		// the server for it. The queued close checks it is still this listener: one queued by an old door must not
		// close a door opened since.
		made.on("error", (error) => {
			void oneAtATime(async () => {
				if (W.listener === made) await doClose(`the NetBird door closed: ${plainWords(error)}`);
			}).catch(() => {});
		});
		made.unref();
		W.listener = made;
		DOOR_LISTENERS.set(listenerKey(want), made);
		W.bound = { address: want.address, port: want.port };
		W.origin = `https://${want.address}:${want.port}`;
		W.failure = "";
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
				const current = door.value;
				if (current.address === state.address && current.port === state.port) return null;
				await door.change((draft) => {
					draft.address = state.address;
					draft.port = state.port;
				}, ctx);
				return null;
			},
		};
	});
}
