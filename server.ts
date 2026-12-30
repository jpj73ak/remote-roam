// The access kind on the server: the state's store, the thing's members and methods, the tailnet status refresh
// and funnel dead-man's switch, the shared link flows and ledger glue, and the facet wiring for the doors' modules
// (NetBird, Headscale, tailcat bridge, OpenTunnel), the PWA and the recovery remote.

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
import { killStaleBridge, readBridge, stopBridge } from "./bridge.ts";
import { bridgeAnswer, bridgeStartNow, bridgeStopNow, withBridgeLock } from "./bridge-service.ts";
import {
	ACCESS_KIND,
	type AccessId,
	AccessKind,
	type InviteRole,
	type LedgerEntryData,
	type LinkChannel,
	type LinkData,
	type LinkId,
	type LinkState,
	type LinkVia,
	type RecoveryData,
	SignInRecovery,
	type StatusData,
	type WhoRowData,
} from "./contract.ts";
import { headscaleApi, readHeadscaleConfig } from "./headscale.ts";
import {
	headscaleAuthorizeDeviceNow,
	headscaleCheckNow,
	headscaleClearNow,
	headscaleConfigureNow,
	headscaleDevicesNow,
	headscaleJoinKeyNow,
	headscaleRemoveDeviceNow,
	headscaleSnapshotNow,
} from "./headscale-service.ts";
import { LedgerStore, serveLedger } from "./ledger.ts";
import { netbirdApi, readNetbirdConfig } from "./netbird.ts";
import { netbirdDoorCaPem, netbirdDoorState, serveNetbirdDoorStore } from "./netbird-door.ts";
import {
	netbirdCheckNow,
	netbirdClearNow,
	netbirdConfigureNow,
	netbirdPeersNow,
	netbirdRemovePeerNow,
	netbirdSetupKeyNow,
	netbirdSnapshotNow,
	reconcileNetbirdDoor,
	withNetbird,
} from "./netbird-service.ts";
import {
	randomRoute,
	routeHost,
	serveTunnelStore,
	stopTunnelSync,
	type TunnelDoorData,
	TunnelStore,
} from "./opentunnel.ts";
import { DeviceLinks, deviceLinkUrl } from "./own.server.ts";
import { roamPlugin } from "./plugin.ts";
import { HEAD_SCRIPT, iconRoute, MANIFEST, swRoute } from "./pwa.ts";
import { qrOf } from "./qr.ts";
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
	type TailscaleControl,
	tailscale,
} from "./tailscale.ts";
import {
	appendTunnelLinkRoute,
	assertTunnelReady,
	disposeTunnelDoor,
	initTunnelDoor,
	markTunnelLinkRevoked,
	readTunnelState,
	reconcileTunnelOnLoad,
	tunnelAnswer,
	tunnelExtendNow,
	tunnelGetLedgerRow,
	tunnelLinkNow,
	tunnelLogLink,
	tunnelRevokedLinks,
	tunnelRevokeNow,
	tunnelRotateNow,
	tunnelStartNow,
	tunnelStopNow,
	withTunnelLock,
} from "./tunnel-door.ts";
import { hostOfUrl, linkPathOf, originOnly } from "./util.ts";
import { serveWho, WhoStore } from "./who.ts";

// Re-exported for the tests that walk the PWA routes through the server module.
export { iconRoute, swRoute } from "./pwa.ts";

// --- The server's working state --------------------------------------------

/**
 * The base's runtime, captured at the facet's load: whether this is a live server (its tests serve the same facet
 * without one, and must arm nothing and close nothing), the port when a close has to put the serve back, and the
 * host's root helper for work that has no request's context (a timer, a load).
 */
type ServerRuntimeValue = {
	readonly value: {
		listening?(): { readonly port: number } | undefined;
		readonly host?: {
			root<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context): Promise<T>;
		};
	};
};

/** Server state that survives a plugin reload: the funnel's armed timer, the runtime and the process hooks. */
type ServerWorking = {
	runtimeRef: ServerRuntimeValue | undefined;
	serverPort: number;
	/** The funnel the plugin armed, as this process keeps it: `0` with none armed. */
	armedUntil: number;
	/** The one armed funnel timer, and the safety net that runs every minute. */
	armedTimer: NodeJS.Timeout | undefined;
	guardTimer: NodeJS.Timeout | undefined;
	shuttingDown: boolean;
	hooksInstalled: boolean;
};

const SERVER_STATE_KEY = Symbol.for("remote.roam.server-working");
const serverGlobals = globalThis as unknown as Record<symbol, ServerWorking | undefined>;

/** The shared working state: adopted on reload, repaired field by field. */
function sharedServerState(): ServerWorking {
	const existing = serverGlobals[SERVER_STATE_KEY];
	if (existing !== undefined && typeof existing === "object" && existing !== null) {
		if (existing.runtimeRef !== undefined && typeof existing.runtimeRef !== "object") existing.runtimeRef = undefined;
		if (typeof existing.serverPort !== "number" || !Number.isFinite(existing.serverPort) || existing.serverPort < 0)
			existing.serverPort = 0;
		if (typeof existing.armedUntil !== "number" || !Number.isFinite(existing.armedUntil)) existing.armedUntil = 0;
		if (existing.armedTimer !== undefined && typeof existing.armedTimer !== "object") existing.armedTimer = undefined;
		if (existing.guardTimer !== undefined && typeof existing.guardTimer !== "object") existing.guardTimer = undefined;
		if (typeof existing.shuttingDown !== "boolean") existing.shuttingDown = false;
		if (typeof existing.hooksInstalled !== "boolean") existing.hooksInstalled = false;
		return existing;
	}
	const fresh: ServerWorking = {
		runtimeRef: undefined,
		serverPort: 0,
		armedUntil: 0,
		armedTimer: undefined,
		guardTimer: undefined,
		shuttingDown: false,
		hooksInstalled: false,
	};
	serverGlobals[SERVER_STATE_KEY] = fresh;
	return fresh;
}
const serviceState = sharedServerState();

/** Runs `fn` with the base's root context (for work with no request: a timer, a load); `undefined` when the host
 *  has no root helper (a test's facet without one). */
async function withRootContext<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T | undefined> {
	const host = serviceState.runtimeRef?.value.host;
	if (host === undefined) return undefined;
	return await host.root(fn, BACKGROUND_CONTEXT);
}

/** Whether this process is a live Pi Roam server (not a test's kind server). */
function liveServer(): boolean {
	return serviceState.runtimeRef?.value.listening?.() !== undefined;
}

/** The Pi's current listening port (`0` while unknown). */
function currentPort(): number {
	return serviceState.serverPort !== 0
		? serviceState.serverPort
		: (serviceState.runtimeRef?.value.listening?.()?.port ?? 0);
}

/** Node timers hold at most this many milliseconds (~24.8 days); longer waits re-arm in steps. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Clears both funnel timers (the armed timeout and the minute guard). */
function clearFunnelTimers(): void {
	if (serviceState.armedTimer !== undefined) {
		clearTimeout(serviceState.armedTimer);
		serviceState.armedTimer = undefined;
	}
	if (serviceState.guardTimer !== undefined) {
		clearInterval(serviceState.guardTimer);
		serviceState.guardTimer = undefined;
	}
}

/** Disarms the funnel: both timers, the memory, and the marker (a funnel that no longer exists). */
function disarmFunnel(): void {
	clearFunnelTimers();
	serviceState.armedUntil = 0;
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
		const port = currentPort();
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
	serviceState.armedUntil = until;
	const arm = () => {
		const left = until - Date.now();
		if (left <= 0) {
			serviceState.armedTimer = undefined;
			void closeFunnel().catch(() => {});
			return;
		}
		serviceState.armedTimer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
		serviceState.armedTimer.unref?.();
	};
	arm();
	if (serviceState.guardTimer === undefined) {
		serviceState.guardTimer = setInterval(() => {
			if (serviceState.armedUntil !== 0 && Date.now() >= serviceState.armedUntil) void closeFunnel().catch(() => {});
		}, 60_000);
		serviceState.guardTimer.unref?.();
	}
}

/** A Pi Roam shutdown: the tailcat bridge, the OpenTunnel door and an armed (or leftover) funnel close first. */
function shutdownHook(): void {
	if (serviceState.shuttingDown) return;
	serviceState.shuttingDown = true;
	stopBridge();
	stopTunnelSync();
	disposeTunnelDoor();
	// An armed funnel, or a leftover marker (even one past its time): clear both and close the funnel if it is on.
	if (serviceState.armedUntil !== 0 || markerRead() !== null) funnelOffSync();
}

/** Installs the shutdown hooks (once per process; only a live server's: a test's exit closes nothing). */
function installShutdownHooks(): void {
	if (serviceState.hooksInstalled || !liveServer()) return;
	serviceState.hooksInstalled = true;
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

/** Reads the tailnet and Pi Roam's public address, and rewrites the row; answers what it stored. A caller that
 *  already read the control server hands it in so the CLI is not asked twice. */
async function refresh(
	access: AccessId,
	store: StoreOf,
	ctx: Context,
	knownControl?: TailscaleControl,
): Promise<StatusData> {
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
		knownControl !== undefined ? Promise.resolve(knownControl) : readTailscaleControl().catch(() => undefined),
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
		const armed = serviceState.armedUntil !== 0 ? serviceState.armedUntil : markerRead();
		if (armed !== null && Date.now() >= armed) {
			// The dead-man's switch's time has passed while nobody looked (or a persisted marker outlived a reload):
			// close now, and let the stored state say closed.
			await closeFunnel().catch(() => {});
			funnel = false;
		} else {
			funnelExpiresAt = armed;
		}
	} else if (serviceState.armedUntil !== 0 || markerRead() !== null) {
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

// --- Links across the doors ------------------------------------------------

/** The access thing's own store, captured where its members are built (for a fresh status from a helper). */
let statusIo: { readonly access: AccessId; readonly store: StoreOf } | undefined;

/** Reads the tailnet and Pi Roam's public address again (a helper method's fresh status), answering what it stored. */
async function currentStatus(ctx: Context): Promise<StatusData> {
	if (statusIo === undefined) throw new Error("The Tailscale status is not ready");
	return await refresh(statusIo.access, statusIo.store, ctx);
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
		const state = await readTunnelState(ctx);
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

/**
 * When `origin` is an address of the OpenTunnel door or one of its link routes, what the ledger keeps for it: the
 * door `opentunnel` and the tunnel's own host only — the random route is the address's secret and is never kept.
 * `undefined` for any other origin.
 */
async function openTunnelLedgerOf(
	origin: string,
	ctx: Context,
): Promise<{ readonly channel: LinkChannel; readonly origin: string } | undefined> {
	let host = "";
	try {
		host = new URL(origin).hostname;
	} catch {
		return undefined;
	}
	let state: TunnelDoorData;
	try {
		state = await readTunnelState(ctx);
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
	assertTunnelReady();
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
		await tunnelLogLink({ ...ledgerLink, expiresAt }, ctx);
	} else {
		// A duration of our own (at the OpenTunnel door, never past the door's closing time): our own one-use link.
		const now = Date.now();
		const until = door.tunnel === undefined ? now + ms : Math.min(now + ms, door.tunnel.expiresAt);
		if (until <= now) throw new Error("The open door is closing: start it again first.");
		await links.forget({ persons: [known.person] }, ctx);
		const link = await tunnelLogLink({ ...ledgerLink, expiresAt: epochOf(until) }, ctx);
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

/** A NEW person's invite at the door `via` (see `tunnelInviteNow`). */
async function inviteNewAtVia(
	via: LinkVia,
	intendedFor: string,
	role: InviteRole | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<LinkData> {
	return await withTunnelLock(async () => {
		assertTunnelReady();
		const door = await linkDoor(via, ctx);
		if (currentPort() === 0) throw new Error("pi-roam: the server does not listen yet");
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
		const link = await tunnelLogLink(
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
		if (door.tunnel !== undefined) await appendTunnelLinkRoute(door.tunnel, { route, link, url: rewritten }, ctx);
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
		assertTunnelReady();
		const row = await tunnelGetLedgerRow(link, ctx);
		if (row === null) throw new Error("That link is not in the ledger.");
		const revoked = await tunnelRevokedLinks(ctx);
		const now = Date.now();
		if (row.replacedAt !== null || revoked.has(String(link)) || (row.expiresAt !== null && row.expiresAt <= now)) {
			throw new Error("That link is not live any more (it is expired, revoked or replaced).");
		}
		if (row.channel === "opentunnel") {
			const state = await readTunnelState(ctx);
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
			await markTunnelLinkRevoked(link, "", ctx);
			return withState(row, now, now);
		}
		if (row.channel === "headscale" && row.headscaleKey !== undefined) {
			const config = readHeadscaleConfig();
			if (config === undefined) {
				throw new Error("Headscale is not set up: its join key cannot be revoked without the API key.");
			}
			// Deleting an auth key stops NEW devices joining with it; a device that already joined stays until removed.
			await headscaleApi(config).deleteKey(row.headscaleKey);
			await markTunnelLinkRevoked(link, "", ctx);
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
			await markTunnelLinkRevoked(link, "", ctx);
			return withState(row, now, now);
		}
		if ((row.purpose === "recovery" || row.purpose === "owner-login") && row.person !== null) {
			// A sign-in link (a device link for that person, or the owner; or one of our own longer-lived links):
			// forgetting their unused links in both stores kills whichever one this row minted at once.
			const links = await ctx.get(DeviceLinks, {});
			await links.forget({ persons: [row.person] }, ctx);
			const longer = await ctx.get(SignInLinks, {});
			await longer.forget({ persons: [row.person] }, ctx);
			await markTunnelLinkRevoked(link, "", ctx);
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
	const revoked = await tunnelRevokedLinks(ctx);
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
			await reconcileNetbirdDoor(ctx, currentPort());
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
		initTunnelDoor({
			io: {
				read: (ctx) => tunnelStore.get({}, ctx),
				write: (state, ctx) => tunnelStore.set({ state }, ctx).then(() => undefined),
				log: (link, ctx) => ledgerRef.log({ link }, ctx),
				get: (link, ctx) => ledgerRef.get({ link }, ctx),
				recent: (ctx) => ledgerRef.recent({ limit: 100 }, ctx),
			},
			port: () => currentPort(),
			withRootContext: (fn) => withRootContext(fn),
		});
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
		serviceState.runtimeRef = self.registry(ServerRuntime);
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
					return rows.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 1000);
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
			serviceState.serverPort = port;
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
					const control = await readTailscaleControl();
					if (control.server === "headscale") {
						throw new Error(
							"Funnel runs on Tailscale's hosted service and is not available on Headscale — use the OpenTunnel door or the NetBird door for guests.",
						);
					}
					await tailscale(["funnel", "--bg", String(port)]);
					const until = Date.now() + ms;
					markerWrite(until);
					armFunnelExpiry(until);
					return withNetbird(await refresh(thing, store, ctx, control));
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
					const rows = await ledger.recent({ limit: 200 }, ctx);
					const revoked = await tunnelRevokedLinks(ctx);
					const now = Date.now();
					return rows.map((row) => withState(row, now, revoked.get(String(row.link))));
				},
				relabel: async ({ link, intendedFor }, ctx) => {
					const row = await ledger.relabel({ link, intendedFor: intendedFor.trim() }, ctx);
					const revoked = await tunnelRevokedLinks(ctx);
					return withState(row, Date.now(), revoked.get(String(link)));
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
					await bridgeStartNow({ duration, ...(intendedFor === undefined ? {} : { intendedFor }), port }, ctx),
				bridgeStop: async (_input, ctx) => await bridgeStopNow(ctx),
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
				netbirdCheck: async (_input, ctx) => {
					await netbirdCheckNow();
					return await reconcileNetbirdDoor(ctx, currentPort());
				},
				netbirdPeers: async (_input, ctx) => {
					const peers = await netbirdPeersNow();
					await reconcileNetbirdDoor(ctx, currentPort());
					return peers;
				},
				netbirdSnapshot: async (_input, ctx) => {
					const snap = await netbirdSnapshotNow();
					const part = await reconcileNetbirdDoor(ctx, currentPort());
					return { part, list: snap.part.state === "ready" ? snap.list : [] };
				},
				netbirdSetupKey: async ({ intendedFor, days }, ctx) =>
					netbirdSetupKeyNow({ intendedFor, ...(days === undefined ? {} : { days }) }, ctx),
				netbirdRemovePeer: async ({ peer }, ctx) => {
					const done = await netbirdRemovePeerNow(peer);
					await reconcileNetbirdDoor(ctx, currentPort());
					return done;
				},
				netbirdConfigure: async ({ url, token }, ctx) => {
					await netbirdConfigureNow({ url, token });
					return await reconcileNetbirdDoor(ctx, currentPort());
				},
				netbirdClear: async (_input, ctx) => {
					netbirdClearNow();
					return await reconcileNetbirdDoor(ctx, currentPort());
				},
				headscaleCheck: async (_input, _ctx) => await headscaleCheckNow(),
				headscaleDevices: async (_input, _ctx) => await headscaleDevicesNow(),
				headscaleSnapshot: async (_input, _ctx) => await headscaleSnapshotNow(),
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
	// The PWA: the manifest, the icons, the worker, the NetBird door's local CA, and the head script that links them
	// into every page.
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
				"GET /_remote-roam/netbird-ca.pem": {
					public: true,
					handler: async () => {
						const pem = netbirdDoorCaPem();
						if (pem === undefined) {
							return {
								kind: "json" as const,
								status: 404,
								value: { error: "No NetBird door certificate has been made yet." },
							};
						}
						const bytes = Buffer.from(pem, "utf8");
						return {
							kind: "bytes" as const,
							mime: "application/x-pem-file; charset=utf-8",
							size: bytes.length,
							download: "remote-roam-netbird-ca.pem",
							read: async (offset: number, length: number) => bytes.subarray(offset, offset + length),
							headers: { "Cache-Control": "no-store" },
						};
					},
				},
			},
		});
		self.contribute(PageHeadScripts, { source: HEAD_SCRIPT, when: "always" });
		return {};
	});
});
