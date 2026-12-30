// The OpenTunnel door: its stored session and per-link routes, the tunnel lock, the expiry timer and minute guard,
// the periodic daemon-presence check, and every door action (answer, start, stop, extend, rotate, link, revoke,
// install, load reconcile). The `opentunnel` CLI and its files live in `opentunnel.ts`. Runtime state (the lock,
// timer handles, armed time, last visit tally and active presence check) is shared through the global object under
// a well-known key, so a reloaded module adopts the running door instead of double-arming or dropping its
// dead-man's switch.

import { type Context, type Ctx, epochOf, type PersonId, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { People } from "@earendil-works/pi-roam/v1/server";
import type { LedgerRowData, LinkData, LinkId, TunnelLinkData, TunnelStateData, TunnelVisitData } from "./contract.ts";
import { LedgerStore, type NewLinkData } from "./ledger.ts";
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
	type TunnelDoorData,
	type TunnelRevocationData,
	type TunnelVisitEvent,
	writeRoutes,
} from "./opentunnel.ts";
import { qrOf } from "./qr.ts";
import { durationMs } from "./tailscale.ts";
import { linkPathOf, plainFailure } from "./util.ts";

/** What the door's helpers reach: references captured where the access thing's object is built. */
export type TunnelIo = {
	read(ctx: Context): Promise<TunnelDoorData>;
	write(state: TunnelDoorData, ctx: Context): Promise<void>;
	log(link: NewLinkData, ctx: Context): Promise<LinkId>;
	get(link: LinkId, ctx: Context): Promise<LedgerRowData | null>;
	recent(ctx: Context): Promise<readonly LedgerRowData[]>;
};

/** What the door's timers need from the server: the port it forwards to and a root context for timer work. */
export type TunnelDoorDeps = {
	readonly port: () => number;
	readonly withRootContext: <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => Promise<T | undefined>;
};

/** One door session's visit tallies already noted in the ledger. */
type VisitTally = { readonly uses: number; readonly last: number };
type TunnelTally = { readonly startedAt: number; readonly tallies: ReadonlyMap<string, VisitTally> };

/** The door's working state, shared across a reload through the global object. */
type TunnelRuntime = {
	io: TunnelIo | undefined;
	deps: TunnelDoorDeps | undefined;
	/** One door-state transition at a time. */
	flight: Promise<unknown>;
	/** The armed closing timer and its minute guard. */
	timer: NodeJS.Timeout | undefined;
	guard: NodeJS.Timeout | undefined;
	/** The closing time (epoch ms, `0` with none). */
	armedUntil: number;
	/** The rearming daemon-presence check, its generation and in-flight run. */
	presenceTimer: NodeJS.Timeout | undefined;
	presenceGeneration: number;
	presenceFlight: Promise<void> | undefined;
	/** The last visit tallies noted in the ledger for one door session (skips unchanged ledger work). */
	lastTally: TunnelTally | undefined;
};

const RUNTIME_KEY = Symbol.for("remote.roam.open-tunnel-door");
const runtimeGlobals = globalThis as unknown as Record<symbol, TunnelRuntime | undefined>;

/** The shared working state: adopted on reload, repaired field by field. */
function sharedRuntime(): TunnelRuntime {
	const existing = runtimeGlobals[RUNTIME_KEY];
	if (existing !== undefined && typeof existing === "object" && existing !== null) {
		if (typeof existing.flight?.then !== "function") existing.flight = Promise.resolve();
		if (typeof existing.armedUntil !== "number" || !Number.isFinite(existing.armedUntil)) existing.armedUntil = 0;
		if (
			typeof existing.presenceGeneration !== "number" ||
			!Number.isFinite(existing.presenceGeneration) ||
			existing.presenceGeneration < 0
		) {
			existing.presenceGeneration = 0;
		}
		if (typeof existing.presenceFlight?.then !== "function") existing.presenceFlight = undefined;
		if (existing.io !== undefined && typeof existing.io !== "object") existing.io = undefined;
		if (
			existing.deps !== undefined &&
			(typeof (existing.deps as Partial<TunnelDoorDeps>).port !== "function" ||
				typeof (existing.deps as Partial<TunnelDoorDeps>).withRootContext !== "function")
		) {
			existing.deps = undefined;
		}
		if (existing.timer !== undefined && typeof existing.timer !== "object") existing.timer = undefined;
		if (existing.guard !== undefined && typeof existing.guard !== "object") existing.guard = undefined;
		if (existing.presenceTimer !== undefined && typeof existing.presenceTimer !== "object")
			existing.presenceTimer = undefined;
		if (existing.lastTally !== undefined) {
			const tally = existing.lastTally as Partial<TunnelTally> | undefined;
			if (
				tally === undefined ||
				typeof tally.startedAt !== "number" ||
				!Number.isFinite(tally.startedAt) ||
				!(tally.tallies instanceof Map)
			) {
				existing.lastTally = undefined;
			}
		}
		return existing;
	}
	const fresh: TunnelRuntime = {
		io: undefined,
		deps: undefined,
		flight: Promise.resolve(),
		timer: undefined,
		guard: undefined,
		armedUntil: 0,
		presenceTimer: undefined,
		presenceGeneration: 0,
		presenceFlight: undefined,
		lastTally: undefined,
	};
	runtimeGlobals[RUNTIME_KEY] = fresh;
	return fresh;
}
const rt = sharedRuntime();

/** Node timers hold at most this many milliseconds (~24.8 days); longer waits re-arm in steps. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** How often the detached daemon's presence is checked while a door session is open. */
const PRESENCE_INTERVAL_MS = 30_000;
/** What the ledger calls the door's own row when the owner gave it no name: the door is for anyone holding its QR. */
const DOOR_NAME = "Anyone with the door link";

/** Wires or refreshes the door's dependencies from the facet; the adopted timers, lock and tally stay as they are. */
export function initTunnelDoor(input: TunnelDoorDeps & { readonly io: TunnelIo | undefined }): void {
	rt.io = input.io;
	rt.deps = { port: input.port, withRootContext: input.withRootContext };
}

/** Clears the door's timers and dependencies (shutdown or plugin teardown); the stored door state is not touched. */
export function disposeTunnelDoor(): void {
	disarmTunnel();
	rt.io = undefined;
	rt.deps = undefined;
	rt.flight = Promise.resolve();
	rt.lastTally = undefined;
}

/** The door's references, throwing the plain-English refusal when the facet has not supplied them yet. */
function requireIo(): TunnelIo {
	const io = rt.io;
	if (io === undefined) throw new Error("OpenTunnel is not ready");
	return io;
}

/** The Pi's current port, as the server's dependency says. */
function tunnelPort(): number {
	return rt.deps?.port() ?? 0;
}

/** Throws the plain-English refusal when the facet has not supplied the door's references yet. */
export function assertTunnelReady(): void {
	requireIo();
}

/** Runs `fn` with the base's root context; `undefined` when the host has no root helper. */
async function withRoot<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T | undefined> {
	const deps = rt.deps;
	if (deps === undefined) return undefined;
	return await deps.withRootContext(fn);
}

/** One OpenTunnel door-state transition at a time: every mutating operation reads the state inside the locked step
 *  so it sees the latest state, and writes the whole document back without clobbering a concurrent change. */
export function withTunnelLock<T>(step: () => Promise<T>): Promise<T> {
	const next = rt.flight.then(step, step);
	rt.flight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

/** Clears the expiry timer, minute guard and presence check, and forgets the armed time. */
function disarmTunnel(): void {
	if (rt.timer !== undefined) {
		clearTimeout(rt.timer);
		rt.timer = undefined;
	}
	if (rt.guard !== undefined) {
		clearInterval(rt.guard);
		rt.guard = undefined;
	}
	if (rt.presenceTimer !== undefined) {
		clearTimeout(rt.presenceTimer);
		rt.presenceTimer = undefined;
	}
	rt.armedUntil = 0;
	rt.presenceGeneration += 1;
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

/** The door's stored state now; throws "OpenTunnel is not ready" before the facet supplies its references. */
export async function readTunnelState(ctx: Context): Promise<TunnelDoorData> {
	return await requireIo().read(ctx);
}

/** Logs one link in the ledger through the door's captured ledger reference. */
export async function tunnelLogLink(link: NewLinkData, ctx: Context): Promise<LinkId> {
	return await requireIo().log(link, ctx);
}

/** One ledger row by its link id through the door's captured ledger reference. */
export async function tunnelGetLedgerRow(link: LinkId, ctx: Context): Promise<LedgerRowData | null> {
	return await requireIo().get(link, ctx);
}

/** The ledger's revoked rows (link id → when revoked), from the door's stored revocation list; empty when unavailable. */
export async function tunnelRevokedLinks(ctx: Context): Promise<ReadonlyMap<string, number>> {
	const io = rt.io;
	if (io === undefined) return new Map();
	try {
		const state = await io.read(ctx);
		return new Map(state.revoked.map((row) => [String(row.link), row.at]));
	} catch {
		return new Map();
	}
}

/**
 * Notes one ledger row revoked in the door's stored revocation list. The caller holds the tunnel lock (or accepts
 * that a concurrent door change may land between its read and write).
 */
export async function markTunnelLinkRevoked(link: LinkId, route: string, ctx: Context): Promise<void> {
	const io = rt.io;
	if (io === undefined) return;
	const state = await io.read(ctx);
	const list = [...state.revoked];
	addRevoked(list, [{ link, route }], Date.now());
	await io.write({ ...state, revoked: list }, ctx);
}

/**
 * Appends one per-link route to the open door's state and served routes; the caller holds the tunnel lock. On
 * failure the routes file is restored and the untracked ledger row is removed.
 */
export async function appendTunnelLinkRoute(
	state: TunnelDoorData,
	entry: { readonly route: string; readonly link: LinkId; readonly url: string },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const io = requireIo();
	const port = tunnelPort();
	const next: TunnelDoorData = { ...state, links: [...state.links, entry] };
	try {
		writeRoutes(tunnelRoutesOf(next, port));
		await reloadRoutes();
		await io.write(next, ctx);
	} catch (failure) {
		try {
			writeRoutes(tunnelRoutesOf(state, port));
			await reloadRoutes();
		} catch {
			// The routes file cannot be restored; the store still has the old state.
		}
		try {
			await (await ctx.get(LedgerStore, {})).remove({ link: entry.link }, ctx);
		} catch {
			// The row cannot be removed; the refusal below still surfaces.
		}
		throw failure;
	}
}

/** Whether two tally maps hold the same counts and latest times. */
function sameTallies(a: ReadonlyMap<string, VisitTally>, b: ReadonlyMap<string, VisitTally>): boolean {
	if (a.size !== b.size) return false;
	for (const [key, value] of a) {
		const other = b.get(key);
		if (other === undefined || other.uses !== value.uses || other.last !== value.last) return false;
	}
	return true;
}

/**
 * Records each route's visit tally in the ledger: every `connection-opened` of this session, grouped by the door's
 * own row or a link's row (a revoked link's route included), with the latest visit's time. Idempotent — the tally is
 * absolute, so reading the door again does not count the same visits twice.
 */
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
	const previous = rt.lastTally;
	const sameSession = previous !== undefined && previous.startedAt === state.startedAt;
	if (sameSession && sameTallies(previous.tallies, keyed)) return;
	const ledger = await ctx.get(LedgerStore, {});
	for (const [link, tally] of tallies) {
		// Only rows whose absolute tally moved are written (the rest already hold these numbers).
		const prior = sameSession ? previous.tallies.get(String(link)) : undefined;
		if (prior !== undefined && prior.uses === tally.uses && prior.last === tally.last) continue;
		await ledger.activity({ link, uses: tally.uses, at: epochOf(tally.last) }, ctx);
	}
	rt.lastTally = { startedAt: state.startedAt, tallies: keyed };
}

/**
 * The door's state now: the stored session, the daemon's own status, the access log (each visit resolved to the door
 * or the link's owner-given name), and each live per-link route joined to its ledger row.
 */
export async function tunnelAnswer(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	const io = requireIo();
	const state = await io.read(ctx);
	const active = state.startedAt > 0 && state.expiresAt > Date.now();
	const expiredNow = state.startedAt > 0 && !active;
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
	if (active) {
		// The newest rows may not reach an older live link when the ledger has many; ask for those by id.
		const missing = state.links.filter((entry) => !byLink.has(String(entry.link)));
		if (missing.length > 0) {
			const found = await Promise.all(missing.map((entry) => io.get(entry.link, ctx).catch(() => null)));
			for (const row of found) if (row !== null) byLink.set(String(row.link), row);
		}
	}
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
		const io = rt.io;
		if (io === undefined) return;
		await withRoot(async (rootCtx) => {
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

/** Arms the timer that ends the door at `until` (epoch ms), its minute guard and the presence check. */
function armTunnelExpiry(until: number): void {
	disarmTunnel();
	rt.armedUntil = until;
	const arm = () => {
		const left = until - Date.now();
		if (left <= 0) {
			rt.timer = undefined;
			void closeTunnelExpired().catch(() => {});
			return;
		}
		rt.timer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
		rt.timer.unref?.();
	};
	arm();
	rt.guard = setInterval(() => {
		if (rt.armedUntil !== 0 && Date.now() >= rt.armedUntil) void closeTunnelExpired().catch(() => {});
	}, 60_000);
	rt.guard.unref?.();
	armTunnelPresence();
}

/**
 * The daemon-missing cleanup, run inside the tunnel lock: records the session's visits, empties the routes file,
 * revokes the door's and its links' ledger rows, clears the stored state and disarms the timers.
 */
async function clearMissingDaemon(io: TunnelIo, state: TunnelDoorData, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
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
	disarmTunnel();
}

/**
 * Checks whether the detached daemon still answers for an open door session; when it is gone, runs the same
 * cleanup as the daemon-missing load reconcile. Answers whether it closed the door. `generation` guards the
 * timer's presence run against a stale check after stop/restart.
 */
async function presenceStep(generation: number | undefined): Promise<boolean> {
	return await withTunnelLock(async () => {
		if (generation !== undefined && generation !== rt.presenceGeneration) return false;
		const io = rt.io;
		if (io === undefined || rt.deps === undefined) return false;
		const closed = await withRoot(async (rootCtx) => {
			if (generation !== undefined && generation !== rt.presenceGeneration) return false;
			const state = await io.read(rootCtx);
			// Only a live session is watched; an expired one is the expiry timer/guard's to close (its rows expire).
			if (state.startedAt === 0 || state.expiresAt <= Date.now()) return false;
			if ((await daemonStatus()) !== undefined) return false;
			await clearMissingDaemon(io, state, rootCtx);
			return true;
		});
		return closed ?? false;
	});
}

/** The periodic daemon-presence check while a door session is armed; runs once when called directly. */
export async function checkTunnelPresence(): Promise<boolean> {
	return await presenceStep(undefined);
}

/** Schedules the next presence check after `PRESENCE_INTERVAL_MS`, only while a session is armed; never overlaps. */
function armTunnelPresence(): void {
	if (rt.armedUntil === 0 || rt.presenceTimer !== undefined || rt.presenceFlight !== undefined) return;
	const timer = setTimeout(() => {
		if (rt.presenceTimer === timer) rt.presenceTimer = undefined;
		if (rt.armedUntil === 0) return;
		const generation = rt.presenceGeneration;
		const flight = presenceStep(generation)
			.then(() => undefined)
			.catch(() => undefined)
			.finally(() => {
				if (rt.presenceFlight === flight) rt.presenceFlight = undefined;
				if (rt.armedUntil !== 0) armTunnelPresence();
			});
		rt.presenceFlight = flight;
	}, PRESENCE_INTERVAL_MS);
	timer.unref?.();
	rt.presenceTimer = timer;
}

/**
 * On load: adopts a door an earlier run left open (re-arms its timer), or ends one whose time has passed or whose
 * service did not survive (a reboot, a crash) — its addresses are revoked then.
 */
export async function reconcileTunnelOnLoad(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	await withTunnelLock(async () => {
		const io = rt.io;
		if (io === undefined) return;
		const state = await io.read(ctx);
		// No recorded session: nothing to adopt or close (a daemon of a lost session is not ours to guess at here);
		// any timer handle adopted from a reload is cleared so a stale expiry cannot run against a closed door.
		if (state.startedAt === 0) {
			disarmTunnel();
			return;
		}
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
			disarmTunnel();
			return;
		}
		if ((await daemonStatus()) === undefined) {
			await clearMissingDaemon(io, state, ctx);
			return;
		}
		armTunnelExpiry(state.expiresAt);
	});
}

/** Opens the door for `duration`: creates the tunnel on first use, a fresh door route, its ledger row, its timer. */
export async function tunnelStartNow(
	duration: string,
	intendedFor: string | undefined,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = requireIo();
		const ms = durationMs(duration);
		if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${duration}`);
		const port = tunnelPort();
		if (port === 0) throw new Error("pi-roam: the server does not listen yet");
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
			writeRoutes({ [route]: `127.0.0.1:${port}` });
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
export async function tunnelStopNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = requireIo();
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
export async function tunnelExtendNow(duration: string, ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = requireIo();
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
export async function tunnelRotateNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		const io = requireIo();
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "") {
			throw new Error("OpenTunnel is not open: start it first.");
		}
		if (state.startedAt > 0) await recordTunnelVisits(state, ctx);
		const port = tunnelPort();
		if (port === 0) throw new Error("pi-roam: the server does not listen yet");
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
			writeRoutes(tunnelRoutesOf(next, port));
			await reloadRoutes();
			await io.write(next, ctx);
		} catch (failure) {
			// Roll back: the old door route keeps serving and the untracked row is removed.
			try {
				writeRoutes(tunnelRoutesOf(state, port));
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
export async function tunnelLinkNow(
	input: { readonly url: string; readonly intendedFor?: string; readonly person?: PersonId },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<LinkData> {
	return await withTunnelLock(async () => {
		const io = requireIo();
		const state = await io.read(ctx);
		if (state.startedAt === 0 || state.expiresAt <= Date.now() || state.hostname === "") {
			throw new Error("OpenTunnel is off: start it in Ways in first.");
		}
		if (state.links.length >= 256) {
			throw new Error("The door has as many links as it can hold (256): revoke one first.");
		}
		if (tunnelPort() === 0) throw new Error("pi-roam: the server does not listen yet");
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
		await appendTunnelLinkRoute(state, { route, link, url: rewritten }, ctx);
		return { url: rewritten, hostname: new URL(rewritten).host, ...codes };
	});
}

/** Revokes one per-link route now (the caller holds the tunnel lock): its route leaves the routes file, its ledger row reads `revoked`. */
export async function tunnelRevokeNow(link: LinkId, ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	const io = requireIo();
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
	const port = tunnelPort();
	try {
		if (port > 0) {
			writeRoutes(tunnelRoutesOf(next, port));
			await reloadRoutes();
		}
		await io.write(next, ctx);
	} catch (failure) {
		// Put the route back if the state write failed, so the served routes match the stored state.
		try {
			if (port > 0) {
				writeRoutes(tunnelRoutesOf(state, port));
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
export async function tunnelInstallNow(ctx: Ctx<PiRoamPrincipal>): Promise<TunnelStateData> {
	return await withTunnelLock(async () => {
		await downloadOpenTunnel();
		const io = rt.io;
		if (io !== undefined) {
			const state = await io.read(ctx);
			if (state.error !== "") await io.write({ ...state, error: "" }, ctx);
		}
		return await tunnelAnswer(ctx);
	});
}
