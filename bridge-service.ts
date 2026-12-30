// The server side of the tailcat bridge: the one-at-a-time bridge lock (shared across reloads), the bridge's
// ledger activity and revocation notes, its start/stop flows, and its state with a QR code. The child process and
// its marker file live in `bridge.ts`.

import { type Ctx, epochOf, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { type BridgeReading, readBridge, startBridge, stopBridge } from "./bridge.ts";
import type { BridgeStateData } from "./contract.ts";
import { LedgerStore } from "./ledger.ts";
import { qrOf } from "./qr.ts";
import { durationMs } from "./tailscale.ts";
import { markTunnelLinkRevoked, withTunnelLock } from "./tunnel-door.ts";

/** The server-side bridge lock state, shared across a plugin reload through the global object. */
type BridgeWorking = {
	flight: Promise<unknown>;
};

const STATE_KEY = Symbol.for("remote.roam.bridge-service");
const stateGlobals = globalThis as unknown as Record<symbol, BridgeWorking | undefined>;

/** The shared working state: adopted on reload, repaired field by field. */
function sharedState(): BridgeWorking {
	const existing = stateGlobals[STATE_KEY];
	if (existing !== undefined && typeof existing === "object" && existing !== null) {
		if (typeof existing.flight?.then !== "function") existing.flight = Promise.resolve();
		return existing;
	}
	const fresh: BridgeWorking = { flight: Promise.resolve() };
	stateGlobals[STATE_KEY] = fresh;
	return fresh;
}
const W = sharedState();

/** One bridge start/stop at a time (the child and the bridge's ledger row), nested inside a tunnel lock at most
 *  one way: a tunnel lock may take the bridge lock, never the other way around. */
export function withBridgeLock<T>(step: () => Promise<T>): Promise<T> {
	const next = W.flight.then(step, step);
	W.flight = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

/** Notes the bridge's current log tally on its newest ledger row (idempotent: the count is absolute). */
async function recordBridgeActivity(reading: BridgeReading, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	if (reading.log.length === 0) return;
	const ledger = await ctx.get(LedgerStore, {});
	const rows = await ledger.recent({ limit: 200 }, ctx);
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
	const ledger = await ctx.get(LedgerStore, {});
	const rows = await ledger.recent({ limit: 200 }, ctx);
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
		await markTunnelLinkRevoked(row.link, "", ctx);
	});
}

/** The bridge's state with its address as a QR code (the panel's block characters and SVG). */
export async function bridgeAnswer(ctx: Ctx<PiRoamPrincipal>): Promise<BridgeStateData> {
	const reading = readBridge();
	if (reading.on) await recordBridgeActivity(reading, ctx);
	if (reading.address === "") return { ...reading, qr: "", svg: "" };
	const codes = await qrOf(reading.address);
	return { ...reading, ...codes };
}

/** Starts the bridge on `port` for `duration`, logging its ledger row and stopping it again if that row fails. */
export async function bridgeStartNow(
	input: { readonly duration: string; readonly intendedFor?: string; readonly port: number },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<BridgeStateData> {
	return await withBridgeLock(async () => {
		const ms = durationMs(input.duration);
		if (ms === undefined) throw new Error(`Not a duration, or past 90 days: ${input.duration}`);
		if (input.port === 0) throw new Error("pi-roam: the server does not listen yet");
		const named = (input.intendedFor ?? "").trim();
		const reading = await startBridge(input.port, ms, named);
		// The ledger records the bridge and who it is for — never the address, which is the capability itself.
		try {
			const ledger = await ctx.get(LedgerStore, {});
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
	});
}

/** Stops the bridge now, notes its activity and marks its ledger row revoked. */
export async function bridgeStopNow(ctx: Ctx<PiRoamPrincipal>): Promise<BridgeStateData> {
	const before = await withBridgeLock(async () => {
		const reading = readBridge();
		if (reading.on) await recordBridgeActivity(reading, ctx);
		stopBridge();
		return reading;
	});
	if (before.on) await markBridgeRevoked(before.expiresAt, ctx);
	return await bridgeAnswer(ctx);
}
