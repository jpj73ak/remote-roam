// The access kind on the server: the state's store, the thing's members and methods (each a `tailscale` call and a
// rewritten row), the dead-man's switch that closes the funnel of itself, and the PWA's pieces — the web app manifest,
// its icons, a tiny service worker, and the head script that links them into every page.

import { hostname } from "node:os";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	defineFacet,
	type EpochMs,
	epochOf,
	type PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	ThingsList,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import {
	admitOwner,
	Http,
	PageHeadScripts,
	People,
	PublicAddresses,
	RolePersons,
	ServerRuntime,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import QRCode from "qrcode";
import { ICONS } from "./assets.ts";
import { type BridgeReading, killStaleBridge, readBridge, startBridge, stopBridge } from "./bridge.ts";
import {
	ACCESS_KIND,
	type AccessId,
	AccessKind,
	type BridgeStateData,
	type HeadscaleDeviceData,
	type HeadscaleKeyAnswerData,
	type HeadscaleStatusData,
	type InviteRole,
	type LedgerEntryData,
	type LedgerRowData,
	type LinkChannel,
	type LinkData,
	type LinkId,
	type LinkState,
	type LinkVia,
	type NetbirdKeyAnswerData,
	type NetbirdPeerData,
	type NetbirdStatusData,
	type RecoveryData,
	SignInRecovery,
	type StatusData,
	type TunnelLinkData,
	type TunnelStateData,
	type TunnelVisitData,
	type WhoRowData,
} from "./contract.ts";
import {
	clearHeadscaleConfig,
	type HeadscaleDevice,
	headscaleApi,
	readHeadscaleConfig,
	writeHeadscaleConfig,
} from "./headscale.ts";
import { LedgerStore, type NewLinkData, serveLedger } from "./ledger.ts";
import {
	clearNetbirdConfig,
	type NetbirdConfig,
	type NetbirdPeer,
	netbirdApi,
	readNetbirdConfig,
	writeNetbirdConfig,
} from "./netbird.ts";
import {
	closeNetbirdDoor,
	NetbirdDoorStore,
	netbirdDoorState,
	openNetbirdDoor,
	serveNetbirdDoorStore,
} from "./netbird-door.ts";
import {
	daemonStatus,
	downloadOpenTunnel,
	opentunnelBin,
	opentunnelInstalled,
	randomRoute,
	readIdentity,
	readVisits,
	reloadRoutes,
	routeHost,
	runDown,
	runUp,
	serveTunnelStore,
	stopTunnelSync,
	type TunnelDoorData,
	type TunnelRevocationData,
	TunnelStore,
	type TunnelVisitEvent,
	writeRoutes,
} from "./opentunnel.ts";
import { DeviceLinks, deviceLinkUrl } from "./own.server.ts";
import { roamPlugin } from "./plugin.ts";
import { longerSignInUrl, SignInLinks, serveSignInLinks } from "./signin.ts";
import { AccessStore, serveStore } from "./store.ts";
import {
	durationMs,
	funnelOff,
	funnelOffSync,
	markerClear,
	markerRead,
	markerWrite,
	readServe,
	readTailscale,
	readTailscaleControl,
	rewriteLink,
	tailscale,
} from "./tailscale.ts";
import { serveWho, WhoStore } from "./who.ts";

// --- The dead-man's switch -------------------------------------------------

/** The funnel the plugin armed, as this process keeps it: `0` with none armed. */
let armedUntil = 0;

/**
 * The base's runtime, captured at the facet's load: whether this is a live server (its tests serve the same facet
 * without one, and must arm nothing and close nothing), the port when a close has to put the serve back, and the
 * host's root helper for work that has no request's context (a timer, a load).
 */
let runtimeRef:
	| {
			readonly value: {
				listening?(): { readonly port: number } | undefined;
				readonly host?: {
					root<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context): Promise<T>;
				};
			};
	  }
	| undefined;

/** Runs `fn` with the base's root context (for work with no request: a timer, a load); `undefined` when the host
 *  has no root helper (a test's facet without one). */
async function withRootContext<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T | undefined> {
	const host = runtimeRef?.value.host;
	if (host === undefined) return undefined;
	return await host.root(fn, BACKGROUND_CONTEXT);
}

/** Whether this process is a live Pi Roam server (not a test's kind server). */
function liveServer(): boolean {
	return runtimeRef?.value.listening?.() !== undefined;
}

/** Node timers hold at most this many milliseconds (~24.8 days); longer waits re-arm in steps. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The one armed timer, and the safety net that runs every minute. */
let armedTimer: NodeJS.Timeout | undefined;
let guardTimer: NodeJS.Timeout | undefined;

/** The port this Pi listens on, as the object factories capture it (`0` while unknown). */
let serverPort = 0;

/** Clears both funnel timers (the armed timeout and the minute guard). */
function clearFunnelTimers(): void {
	if (armedTimer !== undefined) {
		clearTimeout(armedTimer);
		armedTimer = undefined;
	}
	if (guardTimer !== undefined) {
		clearInterval(guardTimer);
		guardTimer = undefined;
	}
}

/** Disarms the funnel: both timers, the memory, and the marker (a funnel that no longer exists). */
function disarmFunnel(): void {
	clearFunnelTimers();
	armedUntil = 0;
	markerClear();
}

/** Closes the funnel (the CLI and the marker), and disarms; puts the tailnet's serve back even when the CLI fails. */
async function closeFunnel(): Promise<void> {
	disarmFunnel();
	let failed: unknown;
	try {
		await funnelOff();
	} catch (error) {
		failed = error;
	} finally {
		// This CLI's `funnel --bg off` drops the whole serve config: put the tailnet's serve back.
		const port = serverPort !== 0 ? serverPort : (runtimeRef?.value.listening?.()?.port ?? 0);
		if (port > 0) {
			try {
				await tailscale(["serve", "--bg", String(port)]);
			} catch {
				// No serve then; the panel's Serve button brings it back.
			}
		}
	}
	if (failed !== undefined) throw failed;
}

/** Arms the timer that closes the funnel at `until` (epoch ms), and starts the minute guard. */
function armFunnelExpiry(until: number): void {
	clearFunnelTimers();
	armedUntil = until;
	const arm = () => {
		const left = until - Date.now();
		if (left <= 0) {
			armedTimer = undefined;
			void closeFunnel().catch(() => {});
			return;
		}
		armedTimer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
		armedTimer.unref?.();
	};
	arm();
	if (guardTimer === undefined) {
		guardTimer = setInterval(() => {
			if (armedUntil !== 0 && Date.now() >= armedUntil) void closeFunnel().catch(() => {});
		}, 60_000);
		guardTimer.unref?.();
	}
}

/** A Pi Roam shutdown: the tailcat bridge, the OpenTunnel door and an armed (or leftover) funnel close first. */
let shuttingDown = false;
function shutdownHook(): void {
	if (shuttingDown) return;
	shuttingDown = true;
	stopBridge();
	stopTunnelSync();
	// An armed funnel, or a leftover marker (even one past its time): clear both and close the funnel if it is on.
	if (armedUntil !== 0 || markerRead() !== null) funnelOffSync();
}

/** Installs the shutdown hooks (once per process; only a live server's: a test's exit closes nothing). */
let hooksInstalled = false;
function installShutdownHooks(): void {
	if (hooksInstalled || !liveServer()) return;
	hooksInstalled = true;
	for (const signal of ["SIGTERM", "SIGINT", "SIGQUIT"] as const) {
		try {
			process.on(signal, () => {
				shutdownHook();
				process.exit(0);
			});
		} catch {
			// Not a signal of this platform (Windows names none of the three).
		}
	}
	process.on("exit", () => shutdownHook());
}

// --- The state -------------------------------------------------------------

/** A status with no snapshot yet (what the members answer until the first refresh). */
const EMPTY_PEERS: StatusData["peers"] = [];

/** Reads the tailnet and Pi Roam's public address, and rewrites the row; answers what it stored. */
async function refresh(access: AccessId, store: StoreOf, ctx: Context): Promise<StatusData> {
	let hostname = "";
	let tailnet = "";
	let peers: StatusData["peers"] = [];
	let lastError: string | null = null;
	// The three reads are independent: run them together (one `serve status` call serves both funnel and serve).
	const [read, control, serve] = await Promise.all([
		readTailscale().then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		),
		// The control server is read beside the status and never kept in the stored row (like NetBird's part): a
		// failure to read it leaves it unknown rather than failing the status.
		readTailscaleControl().catch(() => undefined),
		readServe(),
	]);
	if (read.ok) {
		hostname = read.value.hostname;
		tailnet = read.value.tailnet;
		peers = read.value.peers;
	} else {
		lastError = String((read.error as Error).message ?? read.error).slice(0, 300);
	}
	let funnel = serve?.funnelOn === true;
	let funnelExpiresAt: number | null = null;
	if (funnel) {
		const armed = armedUntil !== 0 ? armedUntil : markerRead();
		if (armed !== null && Date.now() >= armed) {
			// The dead-man's switch's time has passed while nobody looked (or a persisted marker outlived a reload):
			// close now, and let the stored state say closed.
			await closeFunnel().catch(() => {});
			funnel = false;
		} else {
			funnelExpiresAt = armed;
		}
	} else if (armedUntil !== 0 || markerRead() !== null) {
		// The CLI says closed: forget an armed timer (and any stale marker) of a funnel that no longer exists.
		disarmFunnel();
	}
	const publicHost = publicHostNow();
	const serveOn =
		hostname === ""
			? false
			: funnel
				? true
				: (serve?.hostnames ?? []).some((name) => name === hostname || name.startsWith(`${hostname}:`));
	const status: StatusData = {
		hostname,
		tailnet,
		url: serveOn ? `https://${hostname}` : "",
		serveOn,
		funnelOn: funnel,
		funnelExpiresAt,
		peers,
		publicHost,
		updatedAt: Date.now(),
		lastError,
	};
	await store.put({ access, status }, ctx);
	return control === undefined ? status : { ...status, control };
}

/** The store as the facet's code uses it: the whole-row writes. */
type StoreOf = {
	put(input: { access: AccessId; status: StatusData }, ctx: Context): Promise<null>;
};

/** The public addresses, best first, as the facet's factories capture them (a host name's first of its kind wins). */
let publicAddresses: { readonly value: readonly { readonly kind: string; readonly origin?: string }[] } | undefined;

/** The Pi's public host name (its first host-name address), `""` with none. */
function publicHostNow(): string {
	const list = publicAddresses?.value ?? [];
	const host = list.find((address) => address.kind === "host");
	return host?.origin === undefined ? "" : host.origin.replace(/^https?:\/\//, "");
}

/** Serves Pi Roam on the tailnet at `port` (a port of `0`: not listening). */
async function serveUp(port: number): Promise<void> {
	if (port === 0) throw new Error("pi-roam: the server does not listen yet");
	await tailscale(["serve", "--bg", String(port)]);
}

// --- The OpenTunnel door ---------------------------------------------------

/** What the door's helpers reach: references captured where the access thing's object is built. */
type TunnelIo = {
	read(ctx: Context): Promise<TunnelDoorData>;
	write(state: TunnelDoorData, ctx: Context): Promise<void>;
	log(link: NewLinkData, ctx: Context): Promise<LinkId>;
	get(link: LinkId, ctx: Context): Promise<LedgerRowData | null>;
	recent(ctx: Context): Promise<readonly LedgerRowData[]>;
};

let tunnelIo: TunnelIo | undefined;

/** One OpenTunnel door-state transition at a time: every mutating operation reads the state inside the locked step
 *  so it sees the latest state, and writes the whole document back without clobbering a concurrent change. */
let tunnelFlight: Promise<unknown> = Promise.resolve();
function withTunnelLock<T>(step: () => Promise<T>): Promise<T> {
	const next = tunnelFlight.then(step, step);
	tunnelFlight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

/** One bridge start/stop at a time (the child and the bridge's ledger row), nested inside a tunnel lock at most
 *  one way: a tunnel lock may take the bridge lock, never the other way around. */
let bridgeFlight: Promise<unknown> = Promise.resolve();
function withBridgeLock<T>(step: () => Promise<T>): Promise<T> {
	const next = bridgeFlight.then(step, step);
	bridgeFlight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}
/** The access thing's own store, captured where its members are built (for a fresh status from a helper). */
let statusIo: { readonly access: AccessId; readonly store: StoreOf } | undefined;

/** Reads the tailnet and Pi Roam's public address again (a helper method's fresh status), answering what it stored. */
async function currentStatus(ctx: Context): Promise<StatusData> {
	if (statusIo === undefined) throw new Error("The Tailscale status is not ready");
	return await refresh(statusIo.access, statusIo.store, ctx);
}
/** The one armed door timer and its minute guard; `tunnelArmedUntil` is the closing time (epoch ms, `0` with none). */
let tunnelTimer: NodeJS.Timeout | undefined;
let tunnelGuard: NodeJS.Timeout | undefined;
let tunnelArmedUntil = 0;

function disarmTunnel(): void {
	if (tunnelTimer !== undefined) {
		clearTimeout(tunnelTimer);
		tunnelTimer = undefined;
	}
	if (tunnelGuard !== undefined) {
		clearInterval(tunnelGuard);
		tunnelGuard = undefined;
	}
	tunnelArmedUntil = 0;
}

/** Keeps `entries` as revoked rows: each once (the first time stays), the newest 200. */
function addRevoked(
	list: TunnelRevocationData[],
	entries: readonly { readonly link: LinkId; readonly route: string }[],
	at: number,
): void {
	for (const entry of entries) {
		if (list.some((row) => String(row.link) === String(entry.link))) continue;
		list.push({ link: entry.link, route: entry.route, at });
	}
	while (list.length > 200) list.shift();
}

/** The routes this Pi serves under `state`: its own port under the door's route and each live link's route. */
function tunnelRoutesOf(state: TunnelDoorData, port: number): Record<string, string> {
	const target = `127.0.0.1:${port}`;
	const routes: Record<string, string> = {};
	if (state.doorRoute !== "") routes[state.doorRoute] = target;
	for (const link of state.links) routes[link.route] = target;
	return routes;
}

/**
 * Where a link made at the door `via` opens: the origin to rewrite onto (the tailnet's `https://<hostname>`, or the
 * open OpenTunnel door's own address), the channel the ledger records, the origin the ledger keeps (for OpenTunnel
 * the tunnel's host only — never its random route), and the door's stored state when it is OpenTunnel's.
 */
async function linkDoor(
	via: LinkVia,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<{
	readonly origin: string;
	readonly channel: LinkChannel;
	readonly ledgerOrigin: string;
	readonly tunnel: TunnelDoorData | undefined;
}> {
	if (via === "opentunnel") {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "" || state.doorRoute === "") {
			throw new Error("OpenTunnel is off: start it in Ways in first.");
		}
		return {
			origin: `https://${routeHost(state.doorRoute, state.hostname)}`,
			channel: "opentunnel",
			ledgerOrigin: `https://${state.hostname}`,
			tunnel: state,
		};
	}
	if (via === "netbird") {
		const door = netbirdDoorState();
		if (!door.open) {
			throw new Error("The NetBird door is not open: the Pi must be a peer on your NetBird network first.");
		}
		return { origin: door.origin, channel: "netbird", ledgerOrigin: door.origin, tunnel: undefined };
	}
	const status = await currentStatus(ctx);
	if (status.hostname === "") {
		throw new Error("Tailnet: this Pi has no tailnet hostname yet — Refresh once Tailscale is up.");
	}
	const origin = `https://${status.hostname}`;
	return { origin, channel: channelOf(status.funnelOn), ledgerOrigin: origin, tunnel: undefined };
}

/** The path and query of a link (`/_pi-roam/invite/#…`), which is what a fresh route keeps; a relative path as it is. */
function linkPathOf(url: string): string {
	if (url.startsWith("/")) return url;
	const parsed = new URL(url);
	return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** The ledger's revoked rows: ledger link id → when it was revoked. */
async function revokedLinks(ctx: Ctx<PiRoamPrincipal>): Promise<ReadonlyMap<string, number>> {
	const io = tunnelIo;
	if (io === undefined) return new Map();
	try {
		const state = await io.read(ctx);
		return new Map(state.revoked.map((row) => [String(row.link), row.at]));
	} catch {
		return new Map();
	}
}

/**
 * Records each route's visit tally in the ledger: every `connection-opened` of this session, grouped by the door's
 * own row or a link's row (a revoked link's route included), with the latest visit's time. Idempotent — the tally is
 * absolute, so reading the door again does not count the same visits twice.
 */
/** The last visit tallies noted in the ledger for one door session (skips the ledger work when nothing changed). */
let lastTunnelTally: { readonly startedAt: number; readonly tallies: ReadonlyMap<string, VisitTally> } | undefined;
type VisitTally = { readonly uses: number; readonly last: number };

function sameTallies(a: ReadonlyMap<string, VisitTally>, b: ReadonlyMap<string, VisitTally>): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		const other = b.get(key);
		if (other === undefined || other.uses !== value.uses || other.last !== value.last) return false;
	}
	return true;
}

async function recordTunnelVisits(
	state: TunnelDoorData,
	ctx: Ctx<PiRoamPrincipal>,
	visits?: readonly TunnelVisitEvent[],
): Promise<void> {
	if (state.startedAt === 0) return;
	const opened = (visits ?? readVisits(5000)).filter((visit) => visit.at >= state.startedAt && visit.event === "open");
	if (opened.length === 0) return;
	const byRoute = new Map<string, LinkId>();
	if (state.doorRoute !== "" && state.doorLink !== null) byRoute.set(state.doorRoute, state.doorLink);
	for (const entry of state.links) byRoute.set(entry.route, entry.link);
	for (const entry of state.revoked) if (!byRoute.has(entry.route)) byRoute.set(entry.route, entry.link);
	const tallies = new Map<LinkId, { uses: number; last: number }>();
	for (const visit of opened) {
		const link = byRoute.get(visit.route);
		if (link === undefined) continue;
		const tally = tallies.get(link) ?? { uses: 0, last: 0 };
		tally.uses += 1;
		tally.last = Math.max(tally.last, visit.at);
		tallies.set(link, tally);
	}
	if (tallies.size === 0) return;
	const keyed = new Map<string, VisitTally>();
	for (const [link, tally] of tallies) keyed.set(String(link), { uses: tally.uses, last: tally.last });
	if (
		lastTunnelTally !== undefined &&
		lastTunnelTally.startedAt === state.startedAt &&
		sameTallies(lastTunnelTally.tallies, keyed)
	)
		return;
	const ledger = await ctx.get(LedgerStore, {});
	for (const [link, tally] of tallies) {
		await ledger.activity({ link, uses: tally.uses, at: epochOf(tally.last) }, ctx);
	}
	lastTunnelTally = { startedAt: state.startedAt, tallies: keyed };
}

/**
 * The door's state now: the stored session, the daemon's own status, the access log (each visit resolved to the door
 * or the link's owner-given name), and each live per-link route joined to its ledger row.
 */
async function tunnelAnswer(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	const io = tunnelIo;
	if (io === undefined) throw new Error("OpenTunnel is not ready");
	const state = await io.read(ctx);
	const expiredNow = state.startedAt > 0 && state.expiresAt <= Date.now();
	const allVisits = state.startedAt > 0 ? readVisits(5000) : [];
	if (state.startedAt > 0) await recordTunnelVisits(state, ctx, allVisits);
	if (expiredNow) {
		// The closing time passed but the timer/guard has not closed the door yet: let it run (never inside this read's
		// caller, which may hold the door's lock).
		const retry = setTimeout(() => {
			void closeTunnelExpired().catch(() => {});
		}, 0);
		retry.unref?.();
	}
	const active = state.startedAt > 0 && state.expiresAt > Date.now();
	const hostname = state.hostname !== "" ? state.hostname : (readIdentity()?.hostname ?? "");
	let phase: TunnelStateData["phase"] = "off";
	let error: string | null = null;
	let connections = 0;
	if (active) {
		const status = await daemonStatus();
		if (status === undefined) {
			phase = "error";
			error = "the OpenTunnel service is not running";
		} else if (status.phase === "provisioning" || status.phase === "no-tunnel") {
			phase = "provisioning";
		} else if (status.phase === "stopped") {
			phase = "error";
			error = status.lastError ?? (state.error !== "" ? state.error : "the tunnel stopped");
		} else {
			phase = "on";
			connections = status.connections;
		}
	} else if (state.error !== "") {
		error = state.error;
	}
	const url =
		active && hostname !== "" && state.doorRoute !== "" ? `https://${routeHost(state.doorRoute, hostname)}` : "";
	const codes = url === "" ? { qr: "", svg: "" } : await qrOf(url);
	const rows = active ? await io.recent(ctx) : [];
	const byLink = new Map(rows.map((row) => [String(row.link), row]));
	const links: TunnelLinkData[] = active
		? state.links.map((entry) => {
				const row = byLink.get(String(entry.link));
				return {
					link: entry.link,
					purpose: row?.purpose ?? "invite",
					intendedFor: row?.intendedFor ?? "",
					person: row?.person ?? null,
					url: entry.url,
					expiresAt: row?.expiresAt ?? (state.expiresAt > 0 ? state.expiresAt : null),
				};
			})
		: [];
	// What each route belonged to: the door, or the link's owner-given name (by its ledger row).
	const known = new Map<string, { readonly door: boolean; readonly label: string }>();
	if (state.doorRoute !== "") known.set(state.doorRoute, { door: true, label: "" });
	for (const entry of state.links) {
		known.set(entry.route, { door: false, label: byLink.get(String(entry.link))?.intendedFor ?? "" });
	}
	for (const entry of state.revoked) {
		if (!known.has(entry.route))
			known.set(entry.route, { door: false, label: byLink.get(String(entry.link))?.intendedFor ?? "" });
	}
	// This session's visits only: the daemon's log goes on across sessions, and an older session's routes are not ours to name.
	const visits: TunnelVisitData[] = active
		? allVisits
				.filter((visit) => visit.at >= state.startedAt)
				.slice(-40)
				.map((visit) => {
					const route = known.get(visit.route);
					return {
						at: visit.at,
						event: visit.event,
						peer: visit.peer,
						door: route?.door === true,
						label: route?.label ?? "",
					};
				})
		: [];
	return {
		on: phase === "on" || phase === "provisioning",
		phase,
		hostname,
		url,
		expiresAt: active ? state.expiresAt : null,
		qr: codes.qr,
		svg: codes.svg,
		links,
		visits,
		connections,
		installed: opentunnelInstalled(),
		error,
	};
}

/** Ends a session whose closing time has passed (the dead-man's switch): the service stops, the door closes, its rows expire. */
async function closeTunnelExpired(): Promise<void> {
	await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) return;
		await withRootContext(async (rootCtx) => {
			const state = await io.read(rootCtx);
			if (state.startedAt === 0) {
				disarmTunnel();
				return;
			}
			if (state.expiresAt > Date.now()) {
				// Not due after all: keep the dead-man's switch armed (a spurious call must not let the timer die).
				armTunnelExpiry(state.expiresAt);
				return;
			}
			await recordTunnelVisits(state, rootCtx).catch(() => {});
			try {
				await runDown();
			} catch (failure) {
				// The service did not stop: do not report the door closed. Keep its state, record why, and retry soon.
				const message = plainFailure(failure);
				try {
					await io.write({ ...state, error: message }, rootCtx);
				} catch {
					// The error cannot be stored; the retry below still tries the stop again.
				}
				armTunnelExpiry(Date.now() + 15_000);
				return;
			}
			disarmTunnel();
			try {
				writeRoutes({});
			} catch {
				// No routes file then; the stopped service serves nothing anyway.
			}
			// No revocations: the rows' own closing time has passed, so the ledger reads them `expired`.
			try {
				await io.write(
					{ ...state, doorRoute: "", doorLink: null, startedAt: 0, expiresAt: 0, links: [], error: "" },
					rootCtx,
				);
			} catch {
				// A closed store or a failed write: the next load reconciles the state.
			}
		});
	});
}

/** Arms the timer that ends the door at `until` (epoch ms) and its minute guard. */
function armTunnelExpiry(until: number): void {
	disarmTunnel();
	tunnelArmedUntil = until;
	const arm = () => {
		const left = until - Date.now();
		if (left <= 0) {
			tunnelTimer = undefined;
			void closeTunnelExpired().catch(() => {});
			return;
		}
		tunnelTimer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
		tunnelTimer.unref?.();
	};
	arm();
	tunnelGuard = setInterval(() => {
		if (tunnelArmedUntil !== 0 && Date.now() >= tunnelArmedUntil) void closeTunnelExpired().catch(() => {});
	}, 60_000);
	tunnelGuard.unref?.();
}

/**
 * On load: adopts a door an earlier run left open (re-arms its timer), or ends one whose time has passed or whose
 * service did not survive (a reboot, a crash) — its addresses are revoked then.
 */
async function reconcileTunnelOnLoad(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) return;
		const state = await io.read(ctx);
		// No recorded session: nothing to adopt or close (a daemon of a lost session is not ours to guess at here).
		if (state.startedAt === 0) return;
		if (state.expiresAt <= Date.now()) {
			await recordTunnelVisits(state, ctx).catch(() => {});
			try {
				await runDown();
			} catch (failure) {
				// The service is still serving an expired door: keep its state (with the plain error) and retry soon.
				try {
					await io.write({ ...state, error: plainFailure(failure) }, ctx);
				} catch {
					// The next load or the retry below will try again.
				}
				armTunnelExpiry(Date.now() + 15_000);
				return;
			}
			try {
				writeRoutes({});
			} catch {
				// No routes file.
			}
			await io.write(
				{ ...state, doorRoute: "", doorLink: null, startedAt: 0, expiresAt: 0, links: [], error: "" },
				ctx,
			);
			return;
		}
		if ((await daemonStatus()) === undefined) {
			await recordTunnelVisits(state, ctx).catch(() => {});
			try {
				writeRoutes({});
			} catch {
				// No routes file.
			}
			const revoked = [...state.revoked];
			const at = Date.now();
			if (state.doorLink !== null && state.doorRoute !== "")
				addRevoked(revoked, [{ link: state.doorLink, route: state.doorRoute }], at);
			for (const link of state.links) addRevoked(revoked, [{ link: link.link, route: link.route }], at);
			await io.write(
				{ ...state, doorRoute: "", doorLink: null, startedAt: 0, expiresAt: 0, links: [], revoked, error: "" },
				ctx,
			);
			return;
		}
		armTunnelExpiry(state.expiresAt);
	});
}

/** Opens the door for `duration`: creates the tunnel on first use, a fresh door route, its ledger row, its timer. */
async function tunnelStartNow(
	duration: string,
	intendedFor: string | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const ms = durationMs(duration);
		if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
		if (serverPort === 0) throw new Error("pi-roam: the server does not listen yet");
		const state = await io.read(ctx);
		if (state.startedAt > 0 && state.expiresAt > Date.now()) {
			throw new Error("OpenTunnel is already open — stop it first, or rotate its address.");
		}
		if (opentunnelBin() === undefined) {
			throw new Error(
				"OpenTunnel is not installed: download the opentunnel binary (Download) or set $OPENTUNNEL_BIN",
			);
		}
		const taken = new Set<string>([
			state.doorRoute,
			...state.links.map((link) => link.route),
			...state.revoked.map((row) => row.route),
		]);
		const route = randomRoute(taken);
		try {
			writeRoutes({ [route]: `127.0.0.1:${serverPort}` });
			await runUp();
		} catch (failure) {
			const message = String((failure as Error).message ?? failure).slice(0, 300);
			await runDown().catch(() => {});
			try {
				writeRoutes({});
			} catch {
				// No routes file.
			}
			await io.write(
				{ ...state, doorRoute: "", doorLink: null, startedAt: 0, expiresAt: 0, links: [], error: message },
				ctx,
			);
			throw failure;
		}
		const hostname = readIdentity()?.hostname ?? "";
		if (hostname === "") {
			await runDown().catch(() => {});
			try {
				writeRoutes({});
			} catch {
				// No routes file.
			}
			throw new Error("opentunnel reported no tunnel hostname");
		}
		const startedAt = Date.now();
		const expiresAt = startedAt + ms;
		const link = await io.log(
			{
				purpose: "door",
				person: null,
				intendedFor: (intendedFor ?? "").trim() || DOOR_NAME,
				channel: "opentunnel",
				origin: `https://${hostname}`,
				expiresAt: epochOf(expiresAt),
			},
			ctx,
		);
		const next: TunnelDoorData = {
			hostname,
			doorRoute: route,
			doorLink: link,
			startedAt,
			expiresAt,
			links: [],
			revoked: state.revoked,
			error: "",
		};
		try {
			await io.write(next, ctx);
		} catch (failure) {
			// The service is up but its state could not be kept: end it and clean up (no untracked public door).
			await runDown().catch(() => {});
			try {
				writeRoutes({});
			} catch {
				// No routes file.
			}
			try {
				await (await ctx.get(LedgerStore, {})).remove({ link }, ctx);
			} catch {
				// The row cannot be removed; the refusal below still surfaces.
			}
			throw failure;
		}
		armTunnelExpiry(expiresAt);
		return await tunnelAnswer(ctx);
	});
}

/** Closes the door now: the service stops, the routes file empties, and its ledger rows read `revoked`. */
async function tunnelStopNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const state = await io.read(ctx);
		if (state.startedAt > 0) await recordTunnelVisits(state, ctx);
		// The state and routes stay as they stand until the service is really down: a failed stop throws to the
		// panel, which says so and lets the operator try again.
		await runDown();
		disarmTunnel();
		try {
			writeRoutes({});
		} catch {
			// No routes file.
		}
		const revoked = [...state.revoked];
		const at = Date.now();
		if (state.doorLink !== null && state.doorRoute !== "")
			addRevoked(revoked, [{ link: state.doorLink, route: state.doorRoute }], at);
		for (const link of state.links) addRevoked(revoked, [{ link: link.link, route: link.route }], at);
		await io.write(
			{ ...state, doorRoute: "", doorLink: null, startedAt: 0, expiresAt: 0, links: [], revoked, error: "" },
			ctx,
		);
		return await tunnelAnswer(ctx);
	});
}

/**
 * Extends the open door by `duration`: its closing time moves out (at most 90 days ahead), the timer re-arms, and
 * the ledger rows that follow the door — its own `door` row and its live links — move with it. The address, its
 * routes and the access log keep as they stand.
 */
async function tunnelExtendNow(duration: string, ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const ms = durationMs(duration);
		if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "") {
			throw new Error("OpenTunnel is not open: start it first.");
		}
		// The added time moves the closing time out, never past 90 days ahead of now.
		const expiresAt = Math.min(state.expiresAt + ms, Date.now() + 90 * 86_400_000);
		await io.write({ ...state, expiresAt }, ctx);
		armTunnelExpiry(expiresAt);
		const ledger = await ctx.get(LedgerStore, {});
		const rows = [state.doorLink, ...state.links.map((link) => link.link)].filter(
			(link): link is LinkId => link !== null,
		);
		if (rows.length > 0) await ledger.extend({ links: rows, expiresAt: epochOf(expiresAt) }, ctx);
		return await tunnelAnswer(ctx);
	});
}

/** Puts the door on a fresh random route: the old route and its ledger row die (`revoked`), a new `door` row opens. */
async function tunnelRotateNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "") {
			throw new Error("OpenTunnel is not open: start it first.");
		}
		if (state.startedAt > 0) await recordTunnelVisits(state, ctx);
		if (serverPort === 0) throw new Error("pi-roam: the server does not listen yet");
		const taken = new Set<string>([
			state.doorRoute,
			...state.links.map((link) => link.route),
			...state.revoked.map((row) => row.route),
		]);
		const route = randomRoute(taken);
		const old = state.doorLink === null ? null : await io.get(state.doorLink, ctx);
		const revoked = [...state.revoked];
		if (state.doorLink !== null && state.doorRoute !== "") {
			addRevoked(revoked, [{ link: state.doorLink, route: state.doorRoute }], Date.now());
		}
		const link = await io.log(
			{
				purpose: "door",
				person: null,
				intendedFor: (old?.intendedFor ?? "").trim() || DOOR_NAME,
				channel: "opentunnel",
				origin: `https://${state.hostname}`,
				expiresAt: epochOf(state.expiresAt),
			},
			ctx,
		);
		const next: TunnelDoorData = { ...state, doorRoute: route, doorLink: link, revoked };
		try {
			writeRoutes(tunnelRoutesOf(next, serverPort));
			await reloadRoutes();
			await io.write(next, ctx);
		} catch (failure) {
			// Roll back: the old door route keeps serving and the untracked row is removed.
			try {
				writeRoutes(tunnelRoutesOf(state, serverPort));
				await reloadRoutes();
			} catch {
				// The routes file cannot be restored; the state below is still the old one.
			}
			try {
				await (await ctx.get(LedgerStore, {})).remove({ link }, ctx);
			} catch {
				// The row cannot be removed; the refusal below still surfaces.
			}
			throw failure;
		}
		return await tunnelAnswer(ctx);
	});
}

/** Mints a link on its own fresh OpenTunnel route: its path on `<route>.<hostname>`, ledger row `invite`, route served. */
async function tunnelLinkNow(
	input: { readonly url: string; readonly intendedFor?: string; readonly person?: PersonId },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<LinkData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "") {
			throw new Error("OpenTunnel is off: start it in Ways in first.");
		}
		if (state.links.length >= 256) {
			throw new Error("The door has as many links as it can hold (256): revoke one first.");
		}
		if (serverPort === 0) throw new Error("pi-roam: the server does not listen yet");
		let bound: PersonId | null = null;
		let named = (input.intendedFor ?? "").trim();
		if (input.person !== undefined) {
			const known = await (await ctx.get(People, {})).named({ person: input.person }, ctx);
			if (known === null) throw new Error("That person is no longer in this Pi.");
			bound = known.person;
			if (named === "") named = known.name;
		}
		const taken = new Set<string>([
			state.doorRoute,
			...state.links.map((link) => link.route),
			...state.revoked.map((row) => row.route),
		]);
		const route = randomRoute(taken);
		const rewritten = `https://${routeHost(route, state.hostname)}${linkPathOf(input.url)}`;
		const codes = await qrOf(rewritten);
		const link = await io.log(
			{
				purpose: "invite",
				person: bound,
				intendedFor: named,
				channel: "opentunnel",
				// The tunnel's own host only: the random route is the link's secret, and the ledger keeps no secret.
				origin: `https://${state.hostname}`,
				expiresAt: epochOf(state.expiresAt),
			},
			ctx,
		);
		const next: TunnelDoorData = { ...state, links: [...state.links, { route, link, url: rewritten }] };
		try {
			writeRoutes(tunnelRoutesOf(next, serverPort));
			await reloadRoutes();
			await io.write(next, ctx);
		} catch (failure) {
			// Roll back the route file and the ledger row the failed write left behind.
			try {
				writeRoutes(tunnelRoutesOf(state, serverPort));
				await reloadRoutes();
			} catch {
				// The routes file cannot be restored; the store still has the old state.
			}
			try {
				await (await ctx.get(LedgerStore, {})).remove({ link }, ctx);
			} catch {
				// The row cannot be removed; the refusal below still surfaces.
			}
			throw failure;
		}
		return { url: rewritten, hostname: new URL(rewritten).host, ...codes };
	});
}

/** Revokes one per-link route now: its route leaves the routes file, and its ledger row reads `revoked`. */
async function tunnelRevokeNow(link: LinkId, ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	const io = tunnelIo;
	if (io === undefined) throw new Error("OpenTunnel is not ready");
	const state = await io.read(ctx);
	if (state.startedAt > 0) await recordTunnelVisits(state, ctx);
	const entry = state.links.find((row) => String(row.link) === String(link));
	if (entry === undefined) {
		if (state.doorLink !== null && String(state.doorLink) === String(link)) {
			throw new Error(
				"That is the open door's own address: rotate the door (a fresh address) or stop OpenTunnel instead.",
			);
		}
		throw new Error("That link has no OpenTunnel address now.");
	}
	const revoked = [...state.revoked];
	addRevoked(revoked, [{ link: entry.link, route: entry.route }], Date.now());
	const next: TunnelDoorData = {
		...state,
		links: state.links.filter((row) => String(row.link) !== String(link)),
		revoked,
	};
	try {
		if (serverPort > 0) {
			writeRoutes(tunnelRoutesOf(next, serverPort));
			await reloadRoutes();
		}
		await io.write(next, ctx);
	} catch (failure) {
		// Put the route back if the state write failed, so the served routes match the stored state.
		try {
			if (serverPort > 0) {
				writeRoutes(tunnelRoutesOf(state, serverPort));
				await reloadRoutes();
			}
		} catch {
			// The routes file cannot be restored; the store still has the old state.
		}
		throw failure;
	}
	return await tunnelAnswer(ctx);
}

/** Downloads this plugin's copy of the `opentunnel` binary when it is missing (checksum-verified); clears a past error. */
async function tunnelInstallNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		await downloadOpenTunnel();
		const io = tunnelIo;
		if (io !== undefined) {
			const state = await io.read(ctx);
			if (state.error !== "") await io.write({ ...state, error: "" }, ctx);
		}
		return await tunnelAnswer(ctx);
	});
}

// --- NetBird (self-hosted) -------------------------------------------------

/** The last NetBird check, as this process keeps it: the Status answer carries this and never calls the network. */
type NetbirdLast = {
	readonly at: number;
	readonly state: NetbirdStatusData["state"];
	readonly url: string;
	readonly error: string;
	readonly peers: number;
	readonly self: NetbirdStatusData["self"];
};
let netbirdLast: NetbirdLast | undefined;

/** A NetBird part without its door half: the door's state is read fresh from the door itself, never remembered. */
type NetbirdCore = Omit<NetbirdStatusData, "door">;

/** The NetBird part of a Status answer: the last known check with the door's own state — fast, and never a call of
 *  NetBird's own. */
function netbirdPart(): NetbirdStatusData {
	const door = netbirdDoorState();
	const last = netbirdLast;
	if (last !== undefined) {
		return { state: last.state, url: last.url, error: last.error, peers: last.peers, self: last.self, door };
	}
	// No check yet: no configuration is `unset`; one that was saved but never proven is `unchecked` (the panel's Test).
	const config = readNetbirdConfig();
	if (config === undefined) return { state: "unset", url: "", error: "", peers: 0, self: null, door };
	return { state: "unchecked", url: originOnly(config.url), error: "", peers: 0, self: null, door };
}

/** A Status answer with the NetBird part of the last known check on it. */
function withNetbird(status: StatusData): StatusData {
	return { ...status, netbird: netbirdPart() };
}

/** The NetBird client for the saved configuration; a plain-English refusal when none is set. */
function netbirdClient(): { readonly config: NetbirdConfig; readonly api: ReturnType<typeof netbirdApi> } {
	const config = readNetbirdConfig();
	if (config === undefined) {
		throw new Error("NetBird is not set up: add the management URL and service-user token first.");
	}
	return { config, api: netbirdApi(config) };
}

/** This machine's own peer among `peers`, best effort by this host's own name; `null` when none matches. */
function netbirdSelfOf(peers: readonly NetbirdPeer[]): NetbirdStatusData["self"] {
	const mine = hostname().toLowerCase();
	if (mine === "") return null;
	// A peer's name, its hostname (mapped into its name) or its DNS label (its first dot-segment) may each carry this
	// host's own name.
	const found = peers.find((peer) => {
		const name = peer.name.toLowerCase();
		return name === mine || name.startsWith(`${mine}.`);
	});
	return found === undefined ? null : { name: found.name, address: found.address };
}

/** Keeps what a look at NetBird said, as the last known check. */
function netbirdRemember(part: NetbirdCore): NetbirdCore {
	netbirdLast = { at: Date.now(), ...part };
	return part;
}

/**
 * Calls the NetBird management API now and answers its fresh state part — never a thrown fetch error: an
 * unreachable server or a refused token comes back as `unreachable` with netbird.ts's own plain sentence naming it.
 */
async function netbirdCheckNow(): Promise<NetbirdCore> {
	const config = readNetbirdConfig();
	if (config === undefined) {
		return netbirdRemember({ state: "unset", url: "", error: "", peers: 0, self: null });
	}
	const url = originOnly(config.url);
	try {
		const peers = await netbirdApi(config).peers();
		return netbirdRemember({
			state: "ready",
			url,
			error: "",
			peers: peers.length,
			self: netbirdSelfOf(peers),
		});
	} catch (failure) {
		return netbirdRemember({
			state: "unreachable",
			url,
			error: String((failure as Error).message ?? failure).slice(0, 300),
			peers: 0,
			self: null,
		});
	}
}

/** The NetBird network's peers; the read itself brings the last known check up to date. */
async function netbirdPeersNow(): Promise<NetbirdPeerData[]> {
	const { config, api } = netbirdClient();
	const peers = await api.peers();
	netbirdRemember({
		state: "ready",
		url: originOnly(config.url),
		error: "",
		peers: peers.length,
		self: netbirdSelfOf(peers),
	});
	return peers;
}

/**
 * Mints a one-off NetBird setup key named `Pi — <intendedFor>` (`days` to live, 7 by default; one use, no groups) for
 * a device to join the NetBird network with. The ledger keeps the key's id — never its plain text, which this answer
 * carries once and no log, answer or row after it.
 */
async function netbirdSetupKeyNow(
	input: { readonly intendedFor: string; readonly days?: number },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<NetbirdKeyAnswerData> {
	const { config, api } = netbirdClient();
	const named = input.intendedFor.trim();
	if (named === "") throw new Error("Say who the setup key is for (e.g. Guest).");
	const label = `Pi — ${named}`.slice(0, 300);
	const minted = await api.createSetupKey({
		name: label,
		expiresInDays: input.days ?? 7,
		usageLimit: 1,
		autoGroups: [],
	});
	const origin = originOnly(config.url);
	const ledger = await ctx.get(LedgerStore, {});
	const link = await ledger.log(
		{
			link: {
				purpose: "netbird-key",
				person: null,
				intendedFor: label,
				channel: "netbird",
				origin,
				expiresAt: epochOf(minted.expiresAt),
				netbirdKey: minted.id,
			},
		},
		ctx,
	);
	return { link, label, key: minted.plainKey, url: origin, expiresAt: epochOf(minted.expiresAt) };
}

/**
 * Removes one NetBird peer: its id, or a name that matches exactly one peer (a name matching none or several is a
 * plain error naming it).
 */
async function netbirdRemovePeerNow(peer: string): Promise<null> {
	const { config, api } = netbirdClient();
	const wanted = peer.trim();
	const peers = await api.peers();
	const byId = peers.find((row) => row.id === wanted);
	let target = byId;
	if (target === undefined) {
		const matches = peers.filter((row) => row.name.toLowerCase() === wanted.toLowerCase());
		if (matches.length === 0) {
			throw new Error(
				`No NetBird peer matches the name "${wanted}": name its id instead (netbirdPeers lists them).`,
			);
		}
		if (matches.length > 1) {
			throw new Error(
				`"${wanted}" matches ${matches.length} NetBird peers: remove one by its id instead (netbirdPeers lists them).`,
			);
		}
		target = matches[0];
	}
	await api.removePeer(target.id);
	netbirdRemember({
		state: "ready",
		url: originOnly(config.url),
		error: "",
		peers: peers.length - 1,
		self: netbirdSelfOf(peers.filter((row) => row.id !== target.id)),
	});
	return null;
}

/** Saves the NetBird configuration (validated by netbird.ts, plain words out) and checks it at once. */
async function netbirdConfigureNow(input: { readonly url: string; readonly token: string }): Promise<NetbirdCore> {
	writeNetbirdConfig({ url: input.url.trim(), token: input.token });
	return await netbirdCheckNow();
}

/** Forgets the NetBird configuration (the token with it) and the last known check with it. */
function netbirdClearNow(): NetbirdCore {
	clearNetbirdConfig();
	netbirdLast = undefined;
	return { state: "unset", url: "", error: "", peers: 0, self: null };
}

/**
 * Puts the NetBird door where the last known check says it stands: open on this Pi's own NetBird address while a
 * configuration is saved, the check said `ready` and this Pi's own peer was found (its address may have changed —
 * the door rebinds); closed otherwise. The door's admitted host follows it in the store, and the fresh NetBird part
 * (door state included) is the answer. Never a call of NetBird's own and never a throw: a door that cannot bind
 * answers its plain `error` instead.
 */
async function reconcileNetbirdDoor(ctx: Ctx<PiRoamPrincipal>): Promise<NetbirdStatusData> {
	const last = netbirdLast;
	const self = last?.self ?? null;
	const port = serverPort !== 0 ? serverPort : (runtimeRef?.value.listening?.()?.port ?? 0);
	const open = readNetbirdConfig() !== undefined && last?.state === "ready" && self !== null && port > 0;
	let next: { readonly address: string; readonly port: number } = { address: "", port: 0 };
	if (open) {
		const door = await openNetbirdDoor({ address: self.address, port });
		if (door.open) next = { address: self.address, port };
	} else {
		await closeNetbirdDoor();
	}
	try {
		const store = await ctx.get(NetbirdDoorStore, {});
		const current = await store.get({}, ctx);
		// Skip the persisted write when the admitted host already stands as it should (no disk churn on every check).
		if (current.address !== next.address || current.port !== next.port) await store.set({ state: next }, ctx);
	} catch {
		// The door itself stands; the store catches up on the next reconcile.
	}
	return netbirdPart();
}

/**
 * When `origin` is an address of the OpenTunnel door or one of its link routes, what the ledger keeps for it: the
 * door `opentunnel` and the tunnel's own host only — the random route is the address's secret and is never kept.
 * `undefined` for any other origin.
 */
async function openTunnelLedgerOf(
	origin: string,
	ctx: Context,
): Promise<{ readonly channel: LinkChannel; readonly origin: string } | undefined> {
	const io = tunnelIo;
	if (io === undefined) return undefined;
	let host = "";
	try {
		host = new URL(origin).hostname;
	} catch {
		return undefined;
	}
	let state: TunnelDoorData;
	try {
		state = await io.read(ctx);
	} catch {
		return undefined;
	}
	if (state.hostname === "") return undefined;
	const suffix = `.${state.hostname}`;
	let route = "";
	if (host === state.hostname) route = "";
	else if (host.endsWith(suffix)) route = host.slice(0, -suffix.length);
	else return undefined;
	const known =
		route === "" ||
		route === state.doorRoute ||
		state.links.some((link) => link.route === route) ||
		state.revoked.some((row) => row.route === route);
	if (!known) return undefined;
	return { channel: "opentunnel", origin: `https://${state.hostname}` };
}

/**
 * A one-time sign-in link at the open door's own address for `person` (the owner by default): the door only shows Pi
 * Roam's signed-out page until a browser is signed in there, and this is how it gets signed in. `duration` is as
 * `signInAtVia` takes it. Recorded in the ledger as `owner-login` for the owner or `recovery` for another person, on the
 * `opentunnel` door with the tunnel's host as the origin (never its random route). Answers the URL, its host and its QR
 * code.
 */
async function tunnelSignInNow(
	person: PersonId | undefined,
	ctx: Ctx<PiRoamPrincipal>,
	duration?: string,
): Promise<LinkData> {
	return await signInAtVia("opentunnel", person, ctx, duration);
}

/**
 * A one-time sign-in link for `person` (the owner by default) at the door `via`: the tailnet's address or the open
 * door's own address. Without `duration` (or with `"10m"` left to Pi Roam's default) it is a device link through Pi
 * Roam's own `DeviceLinks` store (as the recovery links are), lasting Pi Roam's 10 minutes. Any other duration (any
 * valid `duration`, up to 90 days; at the open OpenTunnel door, never past the door's closing time) is one of this
 * plugin's own longer-lived sign-in links. Recorded in the ledger as `owner-login` for the owner or `recovery` for
 * another person, on that door's channel, origin the tunnel's host only for OpenTunnel (never its route). Answers the
 * URL, its host and its QR.
 */
async function signInAtVia(
	via: LinkVia,
	person: PersonId | undefined,
	ctx: Ctx<PiRoamPrincipal>,
	duration?: string,
): Promise<LinkData> {
	const io = tunnelIo;
	if (io === undefined) throw new Error("OpenTunnel is not ready");
	// No duration (or `10m` left to Pi Roam's default) is Pi Roam's own 10-minute device link.
	const isDefault = duration === undefined || duration === "10m";
	const ms = isDefault ? undefined : durationMs(duration);
	if (!isDefault && ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
	const door = await linkDoor(via, ctx);
	const people = await ctx.get(People, {});
	const owner = await people.owner({}, ctx);
	const wanted = person ?? owner.person;
	const known = await people.named({ person: wanted }, ctx);
	if (known === null) throw new Error("That person is no longer in this Pi.");
	const links = await ctx.get(DeviceLinks, {});
	const longer = await ctx.get(SignInLinks, {});
	const alias = (await (await ctx.get(WhoStore, {})).of({ person: known.person }, ctx)).alias;
	const theOwner = String(known.person) === String(owner.person);
	const ledgerLink = {
		purpose: theOwner ? ("owner-login" as const) : ("recovery" as const),
		person: known.person,
		intendedFor: alias === "" ? known.name : `${alias} (${known.name})`,
		channel: door.channel,
		origin: door.ledgerOrigin,
	};
	let token: string;
	let expiresAt: EpochMs;
	let url: string;
	if (ms === undefined) {
		// Pi Roam's own device link, 10 minutes. A longer-lived link the person still had is put out of use.
		await longer.forget({ persons: [known.person] }, ctx);
		({ token, expiresAt } = await links.mint({ person: known.person }, ctx));
		url = deviceLinkUrl(door.origin, token);
		await io.log({ ...ledgerLink, expiresAt }, ctx);
	} else {
		// A duration of our own (at the OpenTunnel door, never past the door's closing time): our own one-use link.
		const now = Date.now();
		const until = door.tunnel === undefined ? now + ms : Math.min(now + ms, door.tunnel.expiresAt);
		if (until <= now) throw new Error("The open door is closing: start it again first.");
		await links.forget({ persons: [known.person] }, ctx);
		const link = await io.log({ ...ledgerLink, expiresAt: epochOf(until) }, ctx);
		({ token, expiresAt } = await longer.mint({ person: known.person, expiresAt: epochOf(until), link }, ctx));
		url = longerSignInUrl(door.origin, token);
	}
	const codes = await qrOf(url);
	return { url, hostname: new URL(door.origin).host, ...codes };
}

/**
 * A NEW person's invite at the door `via`: Pi Roam's own one-use invite link to this Pi (role at Pi, `intendedFor`
 * as its note), rewritten onto the chosen address — a fresh random OpenTunnel route (expiring when the door closes)
 * or the tailnet address (lasting 7 days). Ledger: `invite` on that door; for OpenTunnel the tunnel's host only.
 */
async function tunnelInviteNow(
	input: { readonly intendedFor: string; readonly role?: InviteRole },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<LinkData> {
	return await inviteNewAtVia("opentunnel", input.intendedFor, input.role, ctx);
}

/** What the ledger calls the door's own row when the owner gave it no name: the door is for anyone holding its QR. */
const DOOR_NAME = "Anyone with the door link";

/** A NEW person's invite at the door `via` (see `tunnelInviteNow`). */
async function inviteNewAtVia(
	via: LinkVia,
	intendedFor: string,
	role: InviteRole | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<LinkData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const door = await linkDoor(via, ctx);
		if (serverPort === 0) throw new Error("pi-roam: the server does not listen yet");
		const named = intendedFor.trim();
		if (named === "") throw new Error("Say who the invite is for (e.g. Guest).");
		if (door.tunnel !== undefined && door.tunnel.links.length >= 256) {
			throw new Error("The door has as many links as it can hold (256): revoke one first.");
		}
		// On OpenTunnel the invite lasts as long as the door; on the tailnet, Pi Roam's own default (7 days).
		const nowAt = Date.now();
		const expires = door.tunnel !== undefined ? Math.max(1, door.tunnel.expiresAt - nowAt) : 7 * 24 * 60 * 60_000;
		const space = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		if (space.invite === undefined) throw new Error("This Pi does not let this caller invite people.");
		const made = await space.invite(
			{
				role: role ?? "participant",
				uses: 1,
				expires,
				note: named.slice(0, 200),
			},
			ctx,
		);
		const path = linkPathOf(made.url);
		const route =
			door.tunnel === undefined
				? ""
				: randomRoute(
						new Set([
							door.tunnel.doorRoute,
							...door.tunnel.links.map((link) => link.route),
							...door.tunnel.revoked.map((row) => row.route),
						]),
					);
		const rewritten =
			door.tunnel === undefined
				? `${door.origin}${path}`
				: `https://${routeHost(route, door.tunnel.hostname)}${path}`;
		const codes = await qrOf(rewritten);
		const link = await io.log(
			{
				purpose: "invite",
				person: null,
				intendedFor: named,
				channel: door.channel,
				origin: door.ledgerOrigin,
				expiresAt: door.tunnel === undefined ? epochOf(nowAt + expires) : epochOf(door.tunnel.expiresAt),
			},
			ctx,
		);
		if (door.tunnel !== undefined) {
			const next: TunnelDoorData = {
				...door.tunnel,
				links: [...door.tunnel.links, { route, link, url: rewritten }],
			};
			try {
				writeRoutes(tunnelRoutesOf(next, serverPort));
				await reloadRoutes();
				await io.write(next, ctx);
			} catch (failure) {
				try {
					writeRoutes(tunnelRoutesOf(door.tunnel, serverPort));
					await reloadRoutes();
				} catch {
					// The routes file cannot be restored; the store still has the old state.
				}
				try {
					await (await ctx.get(LedgerStore, {})).remove({ link }, ctx);
				} catch {
					// The row cannot be removed; the refusal below still surfaces.
				}
				throw failure;
			}
		}
		return { url: rewritten, hostname: new URL(rewritten).host, ...codes };
	});
}

/**
 * Revokes a live link by its ledger row and answers the row as it now stands (`revoked`): an OpenTunnel link route
 * (its route dies at once), a tailnet/funnel recovery sign-in link (the person's unused device link is forgotten),
 * or a tailcat bridge row (the bridge stops). Refuses the door's own address, an owner sign-in link and a Share invite.
 */
async function revokeLinkNow(link: LinkId, ctx: Ctx<PiRoamPrincipal>): Promise<LedgerEntryData> {
	return await withTunnelLock(async () => {
		const io = tunnelIo;
		if (io === undefined) throw new Error("OpenTunnel is not ready");
		const row = await io.get(link, ctx);
		if (row === null) throw new Error("That link is not in the ledger.");
		const revoked = await revokedLinks(ctx);
		const now = Date.now();
		if (row.replacedAt !== null || revoked.has(String(link)) || (row.expiresAt !== null && row.expiresAt <= now)) {
			throw new Error("That link is not live any more (it is expired, revoked or replaced).");
		}
		if (row.channel === "opentunnel") {
			const io2 = tunnelIo;
			if (io2 === undefined) throw new Error("OpenTunnel is not ready");
			const state = await io2.read(ctx);
			if (state.links.some((entry) => String(entry.link) === String(link))) {
				// A per-link OpenTunnel route: its route dies at once.
				await tunnelRevokeNow(link, ctx);
				return withState(row, now, now);
			}
			if (state.doorLink !== null && String(state.doorLink) === String(link)) {
				throw new Error(
					"That is the open door's own address: rotate the door (a fresh address) or stop OpenTunnel instead.",
				);
			}
			// Else it is a sign-in link at the door's own address (a device link): forgotten below, like any recovery link.
		}
		if (row.channel === "netbird" && row.netbirdKey !== undefined) {
			const config = readNetbirdConfig();
			if (config !== undefined) {
				// Revoking a setup key stops NEW devices from joining with it; a device that already joined stays joined until
				// its peer is removed — that is NetBird's own rule.
				await netbirdApi(config).revokeSetupKey(row.netbirdKey);
			}
			// Without a saved NetBird configuration there is no server to call back: the row is still revoked here, so
			// a forgotten configuration never pins a live setup-key row in the ledger (issue #2).
			const state = await io.read(ctx);
			const list = [...state.revoked];
			addRevoked(list, [{ link, route: "" }], now);
			await io.write({ ...state, revoked: list }, ctx);
			return withState(row, now, now);
		}
		if (row.channel === "headscale" && row.headscaleKey !== undefined) {
			const config = readHeadscaleConfig();
			if (config === undefined) {
				throw new Error("Headscale is not set up: its join key cannot be revoked without the API key.");
			}
			// Deleting an auth key stops NEW devices joining with it; a device that already joined stays until removed.
			await headscaleApi(config).deleteKey(row.headscaleKey);
			const state = await io.read(ctx);
			const list = [...state.revoked];
			addRevoked(list, [{ link, route: "" }], now);
			await io.write({ ...state, revoked: list }, ctx);
			return withState(row, now, now);
		}
		// A NetBird row without a key id is a sign-in link or an invite at the NetBird door: the sign-in rows fall
		// through to the recovery path below (the person's unused device link is forgotten), the invite to its refusal.
		if (row.purpose === "bridge") {
			// Only stop the child when this row is the running bridge's own run; an older row just reads revoked.
			const currentBridge = readBridge();
			const mine =
				currentBridge.on &&
				row.expiresAt !== null &&
				currentBridge.expiresAt !== null &&
				Number(row.expiresAt) === currentBridge.expiresAt;
			if (mine) {
				await withBridgeLock(async () => {
					const still = readBridge();
					if (still.on && still.expiresAt !== null && Number(row.expiresAt) === still.expiresAt) stopBridge();
				});
			}
			const state = await io.read(ctx);
			const list = [...state.revoked];
			addRevoked(list, [{ link, route: "" }], now);
			await io.write({ ...state, revoked: list }, ctx);
			return withState(row, now, now);
		}
		if ((row.purpose === "recovery" || row.purpose === "owner-login") && row.person !== null) {
			// A sign-in link (a device link for that person, or the owner; or one of our own longer-lived links):
			// forgetting their unused links in both stores kills whichever one this row minted at once.
			const links = await ctx.get(DeviceLinks, {});
			await links.forget({ persons: [row.person] }, ctx);
			const longer = await ctx.get(SignInLinks, {});
			await longer.forget({ persons: [row.person] }, ctx);
			const state = await io.read(ctx);
			const list = [...state.revoked];
			addRevoked(list, [{ link, route: "" }], now);
			await io.write({ ...state, revoked: list }, ctx);
			return withState(row, now, now);
		}
		if (row.purpose === "invite") {
			throw new Error(
				"That invite link is Pi Roam's own: revoke it in the Share dialog it was made in (its row here lasts until its own expiry).",
			);
		}
		throw new Error("That link cannot be revoked here.");
	});
}

/**
 * Takes one row out of the ledger when it is no longer live (`expired`, `replaced` or `revoked`): history the owner
 * clears. A live row is refused — it is revoked first, or left to end on its own. Nothing is un-revoked: the
 * OpenTunnel door's revocation list and Pi's device links are untouched.
 */
async function removeLinkNow(link: LinkId, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const ledgerNow = await ctx.get(LedgerStore, {});
	const row = await ledgerNow.get({ link }, ctx);
	if (row === null) throw new Error("That link is not in the ledger.");
	const revoked = await revokedLinks(ctx);
	const state = withState(row, Date.now(), revoked.get(String(link))).state;
	if (state === "live") {
		throw new Error("That link is still live: revoke it first, or wait until it ends on its own.");
	}
	await ledgerNow.remove({ link }, ctx);
}

// --- The link ledger -------------------------------------------------------

/** The door a link is minted to travel: the funnel when it is open to the public, else the tailnet. */
function channelOf(funnelOn: boolean): LinkChannel {
	return funnelOn ? "funnel" : "tailnet";
}

/** A link's origin (`scheme://host`), with nothing of its path, query or hash: safe to keep in the ledger. */
function originOnly(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

/** A URL's `host` (with its port), or `undefined` when the text does not parse as a URL. */
function hostOfUrl(url: string): string | undefined {
	try {
		const host = new URL(url).host;
		return host === "" ? undefined : host;
	} catch {
		return undefined;
	}
}

/** Notes the bridge's current log tally on its newest ledger row (idempotent: the count is absolute). */
async function recordBridgeActivity(reading: BridgeReading, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (reading.log.length === 0) return;
	const ledger = await ctx.get(LedgerStore, {});
	const rows = await ledger.recent({ limit: 20 }, ctx);
	// The running bridge's own row: the live bridge row whose closing time matches this run's (or the newest live one).
	const row =
		(reading.expiresAt === null
			? undefined
			: rows.find(
					(entry) =>
						entry.purpose === "bridge" &&
						entry.channel === "bridge" &&
						entry.replacedAt === null &&
						entry.expiresAt !== null &&
						Number(entry.expiresAt) === reading.expiresAt,
				)) ??
		rows.find((entry) => entry.purpose === "bridge" && entry.channel === "bridge" && entry.replacedAt === null);
	if (row === undefined) return;
	const last = reading.log[reading.log.length - 1];
	await ledger.activity({ link: row.link, uses: reading.log.length, at: epochOf(last.at) }, ctx);
}

/** Marks the live bridge ledger row for `expiresAt` revoked in the door's revocation list (a stopped bridge must not
 *  stay `live` until its old expiry). Runs outside the bridge lock; takes the tunnel lock itself. */
async function markBridgeRevoked(expiresAt: number | null, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (expiresAt === null) return;
	const io = tunnelIo;
	if (io === undefined) return;
	const ledger = await ctx.get(LedgerStore, {});
	const rows = await ledger.recent({ limit: 20 }, ctx);
	const row = rows.find(
		(entry) =>
			entry.purpose === "bridge" &&
			entry.channel === "bridge" &&
			entry.replacedAt === null &&
			entry.expiresAt !== null &&
			Number(entry.expiresAt) === expiresAt,
	);
	if (row === undefined) return;
	await withTunnelLock(async () => {
		const state = await io.read(ctx);
		const list = [...state.revoked];
		addRevoked(list, [{ link: row.link, route: "" }], Date.now());
		await io.write({ ...state, revoked: list }, ctx);
	});
}

/** The bridge's state with its address as a QR code (the panel's block characters and SVG). */
async function bridgeAnswer(ctx: Ctx<PiRoamPrincipal>): Promise<BridgeStateData> {
	const reading = readBridge();
	if (reading.on) await recordBridgeActivity(reading, ctx);
	if (reading.address === "") return { ...reading, qr: "", svg: "" };
	const codes = await qrOf(reading.address);
	return { ...reading, ...codes };
}

/** One ledger row as the panel reads it: the row, and where it stands now (replaced, then revoked, beat expired). */
function withState(row: Omit<LedgerEntryData, "state">, now: number, revokedAt?: number): LedgerEntryData {
	const state: LinkState =
		row.replacedAt !== null
			? "replaced"
			: revokedAt !== undefined
				? "revoked"
				: row.expiresAt !== null && row.expiresAt <= now
					? "expired"
					: "live";
	return { ...row, state };
}

// --- The QR codes ----------------------------------------------------------

/** A bounded cache of QR renderings by URL (a URL's QR never changes). */
const QR_CACHE = new Map<string, { readonly qr: string; readonly svg: string }>();
const QR_CACHE_MAX = 16;

/** A link's QR code, as terminal text and as SVG markup. */
async function qrOf(url: string): Promise<{ qr: string; svg: string }> {
	const cached = QR_CACHE.get(url);
	if (cached !== undefined) return cached;
	const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 240 });
	const made = { qr: qrBlocks(url), svg };
	if (QR_CACHE.size >= QR_CACHE_MAX) {
		const oldest = QR_CACHE.keys().next().value;
		if (oldest !== undefined) QR_CACHE.delete(oldest);
	}
	QR_CACHE.set(url, made);
	return made;
}

/** A QR code as block characters (no ANSI colors, so any terminal and transcript render it). */
function qrBlocks(url: string): string {
	const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
	const size = qr.modules.size;
	const lines: string[] = [];
	for (let row = 0; row < size; row++) {
		let line = "";
		for (let col = 0; col < size; col++) {
			line += qr.modules.get(row, col) !== 0 ? "\u2588\u2588" : "\u3000";
		}
		lines.push(line);
	}
	return lines.join("\n");
}

// --- The PWA ---------------------------------------------------------------

/** The web app manifest: "Add to Home Screen" opens Pi Roam standalone. */
const MANIFEST = {
	name: "Pi Roam",
	short_name: "Pi Roam",
	description: "Pi Roam, over this machine's Tailscale.",
	start_url: "/",
	scope: "/",
	display: "standalone",
	orientation: "any",
	background_color: "#0f172a",
	theme_color: "#0f172a",
	icons: [
		{ src: "/_remote-roam/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
		{ src: "/_remote-roam/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
	],
};

/** The head script: links the manifest and the icons into every page, and registers the service worker. */
const HEAD_SCRIPT = `(function(){
	try {
		var head = document.head;
		var manifest = document.createElement("link");
		manifest.rel = "manifest";
		manifest.href = "/_remote-roam/manifest.webmanifest";
		head.appendChild(manifest);
		var icon = document.createElement("link");
		icon.rel = "apple-touch-icon";
		icon.href = "/_remote-roam/icon-192.png";
		head.appendChild(icon);
		var theme = document.createElement("meta");
		theme.name = "theme-color";
		theme.content = "#0f172a";
		head.appendChild(theme);
		var mobileWebApp = document.createElement("meta");
		mobileWebApp.name = "apple-mobile-web-app-capable";
		mobileWebApp.content = "yes";
		head.appendChild(mobileWebApp);
		if ("serviceWorker" in navigator) {
			window.addEventListener("load", function () {
				navigator.serviceWorker.register("/_remote-roam/sw.js").catch(function () {});
			});
		}
	} catch (error) {}
})();`;

/** The service worker: enough to make the installed app stand alone; it caches nothing. */
const SERVICE_WORKER = `// pi-remote-roam: the app shell's worker. It caches nothing: Pi Roam's pages are live.
self.addEventListener("install", function () {
	self.skipWaiting();
});
self.addEventListener("activate", function (event) {
	event.waitUntil(self.clients.claim());
});
`;

// --- Headscale --------------------------------------------------------------

/** The Headscale part with nothing configured: `unset`, no URL, no counts. */
const EMPTY_HEADSCALE: HeadscaleStatusData = {
	state: "unset",
	url: "",
	error: "",
	devices: 0,
	approvalOn: false,
	httpsEnabled: false,
};

/** The Headscale client for the saved configuration; a plain-English refusal when none is set. */
function headscaleClient(): {
	readonly config: { readonly url: string; readonly token: string };
	readonly api: ReturnType<typeof headscaleApi>;
} {
	const config = readHeadscaleConfig();
	if (config === undefined) {
		throw new Error("Headscale is not set up: add its API key first.");
	}
	return { config, api: headscaleApi(config) };
}

/** A failure's plain sentence, short enough for a stored error. */
function plainFailure(error: unknown): string {
	return String((error as Error)?.message ?? error).slice(0, 300);
}

/**
 * Calls the Headscale API now and answers the fresh state part — never a thrown fetch error: an unreachable server
 * or a refused key comes back as `unreachable` with headscale.ts's own plain sentence naming it.
 */
async function headscaleCheckNow(): Promise<HeadscaleStatusData> {
	const config = readHeadscaleConfig();
	if (config === undefined) return { ...EMPTY_HEADSCALE };
	const url = originOnly(config.url);
	try {
		const api = headscaleApi(config);
		const [devices, settings] = await Promise.all([api.devices(), api.settings()]);
		return {
			state: "ready",
			url,
			error: "",
			devices: devices.length,
			approvalOn: settings.devicesApprovalOn,
			httpsEnabled: settings.httpsEnabled,
		};
	} catch (error) {
		return {
			state: "unreachable",
			url,
			error: plainFailure(error),
			devices: 0,
			approvalOn: false,
			httpsEnabled: false,
		};
	}
}

/** The Headscale network's devices (a fresh call; a plain error when not set up or unreachable). */
async function headscaleDevicesNow(): Promise<HeadscaleDeviceData[]> {
	const { api } = headscaleClient();
	return (await api.devices()).map((device) => ({ ...device }));
}

/**
 * One Headscale device by its id, or by a name that matches exactly one device: a name matching none or several is
 * a plain error naming it.
 */
async function headscaleDeviceTarget(api: ReturnType<typeof headscaleApi>, asked: string): Promise<HeadscaleDevice> {
	const devices = await api.devices();
	const wanted = asked.trim();
	const byId = devices.find((device) => device.id === wanted);
	if (byId !== undefined) return byId;
	const low = wanted.toLowerCase();
	const matches = devices.filter(
		(device) => device.name.toLowerCase() === low || device.name.toLowerCase().split(".")[0] === low,
	);
	if (matches.length === 0) {
		throw new Error(`No Headscale device matches "${wanted}": name its id instead (headscaleDevices lists them).`);
	}
	if (matches.length > 1) {
		throw new Error(
			`"${wanted}" matches ${matches.length} Headscale devices: name one by its id instead (headscaleDevices lists them).`,
		);
	}
	return matches[0];
}

/** Removes one Headscale device. A device already gone is the answer the caller wanted. */
async function headscaleRemoveDeviceNow(device: string): Promise<null> {
	const { api } = headscaleClient();
	const target = await headscaleDeviceTarget(api, device);
	await api.removeDevice(target.id);
	return null;
}

/** Approves or unapproves one Headscale device. */
async function headscaleAuthorizeDeviceNow(device: string, authorized: boolean): Promise<null> {
	const { api } = headscaleClient();
	const target = await headscaleDeviceTarget(api, device);
	await api.authorizeDevice(target.id, authorized);
	return null;
}

/** Saves the Headscale API key for this Pi's Headscale server (its URL from the tailscale client's own prefs). */
async function headscaleConfigureNow(input: { readonly token: string }): Promise<HeadscaleStatusData> {
	const control = await readTailscaleControl();
	if (control.server !== "headscale") {
		throw new Error("This Pi's tailscale client is not joined to Headscale: there is nothing to set up.");
	}
	writeHeadscaleConfig({ url: control.url, token: input.token.trim() });
	return await headscaleCheckNow();
}

/** Forgets the Headscale configuration (the API key with it). */
function headscaleClearNow(): HeadscaleStatusData {
	clearHeadscaleConfig();
	return { ...EMPTY_HEADSCALE };
}

/**
 * Mints a one-off Headscale join key (auth key, preapproved) described `Pi — <intendedFor>` (`days` to live, 7 by
 * default — Headscale's own range is 1 to 90). The ledger keeps the key's id — never its plain text or the API key.
 */
async function headscaleJoinKeyNow(
	input: { readonly intendedFor: string; readonly days?: number },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<HeadscaleKeyAnswerData> {
	const { config, api } = headscaleClient();
	const named = input.intendedFor.trim();
	if (named === "") throw new Error("Say who the join key is for (e.g. Guest).");
	// Headscale's key description is at most 50 characters.
	const label = `Pi — ${named}`.slice(0, 50);
	const minted = await api.createKey({
		description: label,
		expiresInDays: input.days ?? 7,
		preauthorized: true,
	});
	const origin = originOnly(config.url);
	const ledger = await ctx.get(LedgerStore, {});
	const link = await ledger.log(
		{
			link: {
				purpose: "headscale-key",
				person: null,
				intendedFor: label,
				channel: "headscale",
				origin,
				expiresAt: epochOf(minted.expiresAt),
				headscaleKey: minted.id,
			},
		},
		ctx,
	);
	return {
		link,
		label,
		key: minted.plainKey,
		command: `tailscale up --login-server ${origin} --authkey ${minted.plainKey}`,
		url: origin,
		expiresAt: epochOf(minted.expiresAt),
	};
}

// --- The facet -------------------------------------------------------------

/** The access thing was seeded "Tailscale access" before 0.2.5; a seed's name sticks once the thing is made, so the
 *  old seed name is put right to "Remote Access" once on load. Only that exact name is renamed — a name the owner
 *  gave the thing themselves stays as it is. */
export async function renameLegacyAccessThing(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const listed = await ctx.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" });
	const watching = await listed.list.watch(ctx);
	const rows = watching.value.rows;
	await watching.stop();
	const old = rows.find((row) => !row.hidden && row.name === "Tailscale access");
	if (old === undefined) return;
	const things = await ctx.get(Things, {});
	await things.rename({ thing: old.thing, name: "Remote Access" }, ctx);
}

export default defineFacet((host) => {
	serveStore(host);
	serveLedger(host);
	serveWho(host);
	serveTunnelStore(host);
	serveSignInLinks(host);
	// The NetBird door's own object: its admitted host (a contribution of its own, as the tunnel store's routes are
	// the opentunnel-io object's), and the load-time reconcile that opens a door a restart closed.
	serveNetbirdDoorStore(host, async (ctx) => {
		try {
			// A saved configuration is checked once at load, so a door a restart closed opens again on its own — the
			// check is this load's own, never a request's.
			if (readNetbirdConfig() !== undefined) await netbirdCheckNow();
			await reconcileNetbirdDoor(ctx);
		} catch {
			// The door is reconciled again on the next check; nothing here may fail the access thing.
		}
	});
	// The access thing's name before 0.2.5 was "Tailscale access": its seed name is put right to "Remote Access" on
	// load (a name the owner gave it is never touched).
	host.serve(roamPlugin.local("legacy-name", { version: 1, params: {}, members: {} }), (_params, self) => {
		self.onLive(async (ctx) => {
			try {
				await renameLegacyAccessThing(ctx);
			} catch {
				// The name is tried again on the next load; nothing here may fail the access thing.
			}
		});
		return {};
	});
	// The OpenTunnel door's reach: references for its helpers, the host names Pi Roam's HTTP admission follows while
	// the door is open (a Host neither loopback nor contributed is refused), and the load-time reconcile.
	host.serve(roamPlugin.local("opentunnel-io", { version: 1, params: {}, members: {} }), (_params, self) => {
		const tunnelStore = self.get(TunnelStore, {});
		const ledgerRef = self.get(LedgerStore, {});
		tunnelIo = {
			read: (ctx) => tunnelStore.get({}, ctx),
			write: (state, ctx) => tunnelStore.set({ state }, ctx).then(() => undefined),
			log: (link, ctx) => ledgerRef.log({ link }, ctx),
			get: (link, ctx) => ledgerRef.get({ link }, ctx),
			recent: (ctx) => ledgerRef.recent({ limit: 100 }, ctx),
		};
		// Pi Roam refuses a Host name no plugin admits: the door's live routes are admitted while it is open.
		self.contribute(
			Http,
			self.derive([tunnelStore.hosts], ([hosts]) => ({ hosts })),
		);
		self.onLive(async (ctx) => {
			try {
				await reconcileTunnelOnLoad(ctx);
			} catch {
				// The stored state is reconciled again on the next load; nothing here may fail the access thing.
			}
		});
		return {};
	});
	// A bridge left by an earlier generation or a crashed run ends here, before anything new is offered.
	killStaleBridge();
	// The base's runtime, for the live-server check and the port a close puts back.
	host.serve(roamPlugin.local("runtime", { version: 1, params: {}, members: {} }), (_params, self) => {
		runtimeRef = self.registry(ServerRuntime);
		return {};
	});
	// The owner's recovery links: Pi Roam's native device sign-in for an EXISTING person's row, for the moment every
	// browser they signed in with is gone (stock Pi Roam mints a person's device link only from one of that person's
	// own signed-in browsers). Owner only (`admitOwner`); deliberately never an agent tool, so a guest session's
	// agent cannot mint a person's sign-in link. See contract.ts for the why.
	host.serve(
		SignInRecovery,
		(_params, _principal, _admitted, self) => {
			const addresses = self.registry(PublicAddresses);
			const router = self.registry(Http);
			/** Where a link opens: the configured public address first, else the router's admitted host names. */
			const configuredOrigin = (): string | undefined => {
				const host = (addresses.value ?? []).find((address) => address.kind === "host");
				return host?.origin;
			};
			/** The host names the router admits: the composed router's `hosts` Set (public-address store's, the
			 * start's `--public-host`, and those plugins contribute while open, ours among them); an array or a keyed
			 * object in a test's registry. */
			const admittedHosts = (): readonly string[] => {
				const hosts = (router.value as { hosts?: unknown } | undefined)?.hosts;
				if (hosts instanceof Set) {
					return [...hosts].filter((name): name is string => typeof name === "string" && name !== "");
				}
				const names = Array.isArray(hosts)
					? hosts.map((entry) =>
							typeof entry === "string"
								? entry
								: typeof (entry as { name?: string } | undefined)?.name === "string"
									? (entry as { name: string }).name
									: "",
						)
					: hosts !== undefined && typeof hosts === "object"
						? Object.keys(hosts as Record<string, unknown>)
						: [];
				return names.filter((name) => name !== "");
			};
			/** Where the link goes. No asked origin: this Pi's own address. An asked one: only an address this Pi
			 * answers on (or, on a Pi with no public address at all — a loopback or test Pi — the owner's own). */
			const originOf = (asked: string | undefined): string => {
				const configured = configuredOrigin();
				if (asked !== undefined) {
					const base = new URL(asked);
					if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("invalid link origin");
					if (configured !== undefined || admittedHosts().length > 0) {
						const admitted = new Set(admittedHosts());
						if (configured !== undefined) admitted.add(new URL(configured).host);
						if (!admitted.has(base.host)) throw new Error("that origin is not an address this Pi answers on");
					}
					return base.origin;
				}
				if (configured !== undefined) return configured;
				const first = admittedHosts()[0];
				if (first !== undefined) return `https://${first}`;
				throw new Error("No public address is set: add your .ts.net host name in Settings → Public address first.");
			};
			return {
				listPeople: async (_input, ctx) => {
					const people = await ctx.get(People, {});
					const roles = await ctx.get(RolePersons, { workspace: PI_WORKSPACE });
					const theOwner = String((await people.owner({}, ctx)).person);
					const ids = new Set<string>([
						...(roles.persons.value as readonly PersonId[]).map(String),
						// The owner: role rows may name nobody, but the owner can always sign in as anyone here.
						theOwner,
					]);
					const found = await Promise.all(
						[...ids].map(async (id) => {
							const known = await people.named({ person: id as PersonId }, ctx);
							return known === null
								? undefined
								: { person: id as PersonId, name: known.name, owner: id === theOwner };
						}),
					);
					const rows = found.filter(
						(row): row is { person: PersonId; name: string; owner: boolean } => row !== undefined,
					);
					return rows.sort((a, b) => a.name.localeCompare(b.name));
				},
				makeLink: async ({ person, origin, intendedFor }, ctx): Promise<RecoveryData> => {
					const people = await ctx.get(People, {});
					const known = await people.named({ person }, ctx);
					if (known === null) throw new Error("That person is no longer in this Pi.");
					// Validate the asked origin BEFORE minting: a refused origin must not replace the person's pending link.
					const target = originOf(origin);
					const links = await ctx.get(DeviceLinks, {});
					const { token, expiresAt } = await links.mint({ person }, ctx);
					const url = deviceLinkUrl(target, token);
					const { qr, svg } = await qrOf(url);
					// The ledger: bound to the person it signs in; the owner's name for them when given, else their own.
					// At an OpenTunnel address it is the `opentunnel` door with the tunnel's host only (never its route).
					const ledger = await ctx.get(LedgerStore, {});
					const via = await openTunnelLedgerOf(target, ctx);
					await ledger.log(
						{
							link: {
								purpose: "recovery",
								person,
								intendedFor: (intendedFor ?? "").trim() || known.name,
								channel: via?.channel ?? channelOf((await readServe())?.funnelOn === true),
								origin: via?.origin ?? originOnly(url),
								expiresAt,
							},
						},
						ctx,
					);
					return { url, expiresAt, qr, svg };
				},
			};
		},
		{ admit: admitOwner },
	);
	// The dead-man's switch's memory: a funnel armed before a restart closes as soon as its time has passed, even
	// if nobody opens the panel; and a live server's shutdown hooks go in now (a test's exit closes nothing).
	installShutdownHooks();
	const late = markerRead();
	if (late !== null && late <= Date.now()) {
		if (liveServer()) funnelOffSync();
	} else if (late !== null && liveServer()) {
		armFunnelExpiry(late);
	}
	thingServer(host, AccessKind, {
		implement: ({ thing, self }) => {
			const store = self.get(AccessStore, {});
			const ledger = self.get(LedgerStore, {});
			const whoStore = self.get(WhoStore, {});
			publicAddresses ??= self.registry(PublicAddresses);
			statusIo = { access: thing, store };
			// The port this Pi listens on, as the base's runtime says it (read at the object's start).
			const port = self.registry(ServerRuntime).value.listening?.()?.port ?? 0;
			serverPort = port;
			const read = () => self.liveQuery(store.rows.one, { access: thing }, { first: 1 });
			let row: ReturnType<typeof read> | undefined;
			const theRow = () => {
				row ??= read();
				return row;
			};
			// The stored state's fields only: the NetBird part and the control server are kept in no row.
			const field = <K extends Exclude<keyof StatusData, "netbird" | "control">>(name: K, empty: StatusData[K]) =>
				self.derive([theRow()], ([answer]) => answer?.rows[0]?.[name] ?? empty);
			return {
				hostname: () => field("hostname", ""),
				tailnet: () => field("tailnet", ""),
				url: () => field("url", ""),
				serveOn: () => field("serveOn", false),
				funnelOn: () => field("funnelOn", false),
				funnelExpiresAt: () => field("funnelExpiresAt", null),
				peers: () => field("peers", EMPTY_PEERS),
				publicHost: () => field("publicHost", ""),
				updatedAt: () => field("updatedAt", 0),
				lastError: () => field("lastError", null),
				refresh: (_input, ctx) => refresh(thing, store, ctx).then(withNetbird),
				controlServer: async (_input, _ctx) => await readTailscaleControl(),
				serveStart: async (_input, ctx) => {
					await serveUp(port);
					return withNetbird(await refresh(thing, store, ctx));
				},
				serveStop: async (_input, ctx) => {
					await tailscale(["serve", "reset"]);
					return withNetbird(await refresh(thing, store, ctx));
				},
				funnelStart: async ({ duration }, ctx) => {
					const ms = durationMs(duration);
					if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
					// Funnel rides Tailscale's hosted ingress: a Headscale-joined client cannot offer it.
					if ((await readTailscaleControl()).server === "headscale") {
						throw new Error(
							"Funnel runs on Tailscale's hosted service and is not available on Headscale — use the OpenTunnel door or the NetBird door for guests.",
						);
					}
					await tailscale(["funnel", "--bg", String(port)]);
					const until = Date.now() + ms;
					markerWrite(until);
					armFunnelExpiry(until);
					return withNetbird(await refresh(thing, store, ctx));
				},
				funnelStop: async (_input, ctx) => {
					await closeFunnel();
					return withNetbird(await refresh(thing, store, ctx));
				},
				loginLink: async (_input, ctx) => {
					// The owner's sign-in link at the tailnet door: one use, 10 minutes; a fresh one replaces the older.
					return await signInAtVia("tailnet", undefined, ctx);
				},
				inviteLink: async ({ url, intendedFor, person, via }, ctx) => {
					let host = "";
					let origin = "";
					let channel: LinkChannel = "tailnet";
					if (via === "netbird") {
						// The open NetBird door: its address is the door's own, its ledger channel `netbird`.
						const door = await linkDoor("netbird", ctx);
						origin = door.origin;
						host = new URL(door.origin).host;
						channel = door.channel;
					} else {
						// The tailnet door is the MagicDNS hostname (as `linkDoor` and sign-in links use).
						const status = await refresh(thing, store, ctx);
						host = status.hostname;
						origin = host === "" ? "" : `https://${host}`;
						channel = channelOf(status.funnelOn);
					}
					const rewritten = rewriteLink(url, origin);
					const codes = await qrOf(rewritten);
					// The ledger: who the owner says it is for, and the person it is bound to when one is named. A blank name
					// with a person bound takes that person's name; a link left unnamed is logged as `""` (the panel sets it
					// apart).
					let bound: PersonId | null = null;
					let named = (intendedFor ?? "").trim();
					if (person !== undefined) {
						const known = await (await ctx.get(People, {})).named({ person }, ctx);
						if (known === null) throw new Error("That person is no longer in this Pi.");
						bound = known.person;
						if (named === "") named = known.name;
					}
					await ledger.log(
						{
							link: {
								purpose: "invite",
								person: bound,
								intendedFor: named,
								channel,
								origin: originOnly(rewritten),
								expiresAt: null,
							},
						},
						ctx,
					);
					return { url: rewritten, hostname: hostOfUrl(rewritten) ?? host, ...codes };
				},
				ledger: async (_input, ctx) => {
					const rows = await ledger.recent({ limit: 100 }, ctx);
					const revoked = await revokedLinks(ctx);
					const now = Date.now();
					return rows.map((row) => withState(row, now, revoked.get(String(row.link))));
				},
				relabel: async ({ link, intendedFor }, ctx) => {
					const row = await ledger.relabel({ link, intendedFor: intendedFor.trim() }, ctx);
					const revoked = await revokedLinks(ctx);
					return withState(row, Date.now(), revoked.get(String(row.link)));
				},
				who: async (_input, ctx) => {
					const people = await ctx.get(People, {});
					const roles = await ctx.get(RolePersons, { workspace: PI_WORKSPACE });
					const owner = await people.owner({}, ctx);
					const notes = await whoStore.all({}, ctx);
					const aliases = new Map(notes.map((note) => [String(note.person), note.alias]));
					// The people of this Pi: its owner, whoever has a role at Pi, and anyone still named by a note.
					const ids = new Set<string>([
						String(owner.person),
						...(roles.persons.value as readonly PersonId[]).map(String),
						...aliases.keys(),
					]);
					const found = await Promise.all(
						[...ids].map(async (id): Promise<WhoRowData | undefined> => {
							const known = await people.named({ person: id as PersonId }, ctx);
							if (known === null) return undefined;
							return {
								person: known.person,
								name: known.name,
								alias: aliases.get(id) ?? "",
								owner: String(known.person) === String(owner.person),
							};
						}),
					);
					const rows = found.filter((row): row is WhoRowData => row !== undefined);
					return rows
						.sort((a, b) => a.name.localeCompare(b.name) || a.person.localeCompare(b.person))
						.slice(0, 1000);
				},
				aliasPerson: async ({ person, alias }, ctx) => {
					const people = await ctx.get(People, {});
					const known = await people.named({ person }, ctx);
					if (known === null) throw new Error("That person is no longer in this Pi.");
					const trimmed = alias.trim();
					await whoStore.set({ person, alias: trimmed }, ctx);
					const owner = await people.owner({}, ctx);
					return {
						person,
						name: known.name,
						alias: trimmed,
						owner: String(known.person) === String(owner.person),
					};
				},
				bridge: async (_input, ctx) => await bridgeAnswer(ctx),
				bridgeStart: async ({ duration, intendedFor }, ctx) =>
					await withBridgeLock(async () => {
						const ms = durationMs(duration);
						if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
						if (port === 0) throw new Error("pi-roam: the server does not listen yet");
						const named = (intendedFor ?? "").trim();
						const reading = await startBridge(port, ms, named);
						// The ledger records the bridge and who it is for — never the address, which is the capability itself.
						try {
							await ledger.log(
								{
									link: {
										purpose: "bridge",
										person: null,
										intendedFor: named,
										channel: "bridge",
										origin: "",
										expiresAt: reading.expiresAt === null ? null : epochOf(reading.expiresAt),
									},
								},
								ctx,
							);
						} catch (failure) {
							// No untracked bridge: if its ledger row could not be written, stop it again.
							stopBridge();
							throw failure;
						}
						return await bridgeAnswer(ctx);
					}),
				bridgeStop: async (_input, ctx) => {
					const before = await withBridgeLock(async () => {
						const reading = readBridge();
						if (reading.on) await recordBridgeActivity(reading, ctx);
						stopBridge();
						return reading;
					});
					if (before.on) await markBridgeRevoked(before.expiresAt, ctx);
					return await bridgeAnswer(ctx);
				},
				tunnel: async (_input, ctx) => tunnelAnswer(ctx),
				tunnelStart: async ({ duration, intendedFor }, ctx) => tunnelStartNow(duration, intendedFor, ctx),
				tunnelStop: async (_input, ctx) => tunnelStopNow(ctx),
				tunnelRotate: async (_input, ctx) => tunnelRotateNow(ctx),
				tunnelExtend: async ({ duration }, ctx) => tunnelExtendNow(duration, ctx),
				tunnelLink: async ({ url, intendedFor, person }, ctx) =>
					tunnelLinkNow(
						{
							url,
							...(intendedFor === undefined ? {} : { intendedFor }),
							...(person === undefined ? {} : { person }),
						},
						ctx,
					),
				tunnelRevoke: async ({ link }, ctx) => withTunnelLock(async () => await tunnelRevokeNow(link, ctx)),
				tunnelSignIn: async ({ person, duration }, ctx) => tunnelSignInNow(person, ctx, duration),
				tunnelInvite: async ({ intendedFor, role }, ctx) =>
					tunnelInviteNow({ intendedFor, ...(role === undefined ? {} : { role }) }, ctx),
				signInLink: async ({ via, person, duration }, ctx) => signInAtVia(via, person, ctx, duration),
				inviteNewLink: async ({ via, intendedFor, role }, ctx) => inviteNewAtVia(via, intendedFor, role, ctx),
				revokeLink: async ({ link }, ctx) => revokeLinkNow(link, ctx),
				removeLink: async ({ link }, ctx) => {
					await removeLinkNow(link, ctx);
					return null;
				},
				tunnelInstall: async (_input, ctx) => tunnelInstallNow(ctx),
				netbirdCheck: async (_input, ctx) => {
					await netbirdCheckNow();
					return await reconcileNetbirdDoor(ctx);
				},
				netbirdPeers: async (_input, ctx) => {
					const peers = await netbirdPeersNow();
					await reconcileNetbirdDoor(ctx);
					return peers;
				},
				netbirdSetupKey: async ({ intendedFor, days }, ctx) =>
					netbirdSetupKeyNow({ intendedFor, ...(days === undefined ? {} : { days }) }, ctx),
				netbirdRemovePeer: async ({ peer }, ctx) => {
					const done = await netbirdRemovePeerNow(peer);
					await reconcileNetbirdDoor(ctx);
					return done;
				},
				netbirdConfigure: async ({ url, token }, ctx) => {
					await netbirdConfigureNow({ url, token });
					return await reconcileNetbirdDoor(ctx);
				},
				netbirdClear: async (_input, ctx) => {
					netbirdClearNow();
					return await reconcileNetbirdDoor(ctx);
				},
				headscaleCheck: async (_input, _ctx) => await headscaleCheckNow(),
				headscaleDevices: async (_input, _ctx) => await headscaleDevicesNow(),
				headscaleJoinKey: async ({ intendedFor, days }, ctx) =>
					await headscaleJoinKeyNow({ intendedFor, ...(days === undefined ? {} : { days }) }, ctx),
				headscaleRemoveDevice: async ({ device }, _ctx) => await headscaleRemoveDeviceNow(device),
				headscaleAuthorizeDevice: async ({ device, authorized }, _ctx) =>
					await headscaleAuthorizeDeviceNow(device, authorized),
				headscaleConfigure: async ({ token }, _ctx) => await headscaleConfigureNow({ token }),
				headscaleClear: async (_input, _ctx) => headscaleClearNow(),
			};
		},
		/** The seeded thing is fixed in Pi; its row goes with it all the same. */
		deleted: async (thing: AccessId, ctx: Ctx) => {
			await (await ctx.get(AccessStore, {})).clear({ access: thing }, ctx);
		},
	});
	// The PWA: the manifest, the icons, the worker, and the head script that links them into every page.
	host.serve(roamPlugin.local("pwa", { version: 1, params: {}, members: {} }), (_params, self) => {
		self.contribute(Http, {
			routes: {
				"GET /_remote-roam/manifest.webmanifest": {
					public: true,
					handler: async () => ({ kind: "json" as const, value: MANIFEST }),
				},
				"GET /_remote-roam/sw.js": swRoute(),
				"GET /_remote-roam/icon-192.png": iconRoute(192),
				"GET /_remote-roam/icon-512.png": iconRoute(512),
			},
		});
		self.contribute(PageHeadScripts, { source: HEAD_SCRIPT, when: "always" });
		return {};
	});
});

/**
 * The worker script's route. A `kind: "bytes"` answer is a *ranged* read: the host calls `read(offset, length)` again
 * and again, walking through the body until a read comes back short, so `read` must cut from `offset` and `size` must
 * say how far the body goes - a read that answers the whole body whatever the offset streams it forever, and a browser
 * assembling the worker script then grows its buffer until it dies (issue #1).
 */
export function swRoute() {
	const bytes = new TextEncoder().encode(SERVICE_WORKER);
	return {
		public: true as const,
		handler: async () => ({
			kind: "bytes" as const,
			mime: "text/javascript",
			size: bytes.length,
			inline: true as const,
			read: async (offset: number, length: number) => bytes.subarray(offset, offset + length),
		}),
	};
}

/** One icon route: the PNG at `size`, answered whole (a ranged read like `swRoute`, at a declared `size`). */
export function iconRoute(size: number) {
	const body = ICONS.get(size) ?? new Uint8Array();
	return {
		public: true as const,
		handler: async () => ({
			kind: "bytes" as const,
			mime: "image/png",
			size: body.length,
			inline: true as const,
			read: async (offset: number, length: number) => body.subarray(offset, offset + length),
		}),
	};
}
