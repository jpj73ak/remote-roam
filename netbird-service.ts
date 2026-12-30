// The NetBird part of the access state: the last check remembered for fast Status reads, checking the management
// API, listing and removing peers, minting setup keys, saving or forgetting the configuration, and putting the
// NetBird door where the last check says it stands. The REST client and its private config file live in
// `netbird.ts`; the door itself lives in `netbird-door.ts`.

import { hostname } from "node:os";
import { type Ctx, epochOf, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { NetbirdKeyAnswerData, NetbirdPeerData, NetbirdStatusData, StatusData } from "./contract.ts";
import { LedgerStore } from "./ledger.ts";
import {
	clearNetbirdConfig,
	type NetbirdConfig,
	type NetbirdPeer,
	netbirdApi,
	readNetbirdConfig,
	writeNetbirdConfig,
} from "./netbird.ts";
import { closeNetbirdDoor, NetbirdDoorStore, netbirdDoorState, openNetbirdDoor } from "./netbird-door.ts";
import { originOnly } from "./util.ts";

/** The last NetBird check, as this process keeps it: the Status answer carries this and never calls the network. */
type NetbirdLast = {
	readonly at: number;
	readonly state: NetbirdStatusData["state"];
	readonly url: string;
	readonly error: string;
	readonly peers: number;
	readonly self: NetbirdStatusData["self"];
};

/** A NetBird part without its door half: the door's state is read fresh from the door itself, never remembered. */
type NetbirdCore = Omit<NetbirdStatusData, "door">;

/** The service's working state, shared across a plugin reload through the global object. */
type NetbirdWorking = {
	last: NetbirdLast | undefined;
};

const STATE_KEY = Symbol.for("remote.roam.netbird-service");
const stateGlobals = globalThis as unknown as Record<symbol, NetbirdWorking | undefined>;

/** Whether a remembered check still has the shape this module reads. */
function usableLast(value: unknown): value is NetbirdLast {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	if (typeof row.at !== "number" || !Number.isFinite(row.at)) return false;
	if (row.state !== "unset" && row.state !== "unchecked" && row.state !== "unreachable" && row.state !== "ready")
		return false;
	if (typeof row.url !== "string" || typeof row.error !== "string") return false;
	if (typeof row.peers !== "number" || !Number.isFinite(row.peers) || row.peers < 0) return false;
	if (row.self !== null && row.self !== undefined) {
		if (typeof row.self !== "object") return false;
		const self = row.self as Record<string, unknown>;
		if (typeof self.name !== "string" || typeof self.address !== "string") return false;
	}
	return true;
}

/** The shared working state: adopted on reload, repaired field by field. */
function sharedState(): NetbirdWorking {
	const existing = stateGlobals[STATE_KEY];
	if (existing !== undefined && typeof existing === "object" && existing !== null) {
		if (existing.last !== undefined && !usableLast(existing.last)) existing.last = undefined;
		return existing;
	}
	const fresh: NetbirdWorking = { last: undefined };
	stateGlobals[STATE_KEY] = fresh;
	return fresh;
}
const W = sharedState();

/** The NetBird part of a Status answer: the last known check with the door's own state — fast, and never a call of
 *  NetBird's own. */
export function netbirdPart(): NetbirdStatusData {
	const door = netbirdDoorState();
	const last = W.last;
	if (last !== undefined) {
		return { state: last.state, url: last.url, error: last.error, peers: last.peers, self: last.self, door };
	}
	// No check yet: no configuration is `unset`; one that was saved but never proven is `unchecked` (the panel's Test).
	const config = readNetbirdConfig();
	if (config === undefined) return { state: "unset", url: "", error: "", peers: 0, self: null, door };
	return { state: "unchecked", url: originOnly(config.url), error: "", peers: 0, self: null, door };
}

/** A Status answer with the NetBird part of the last known check on it. */
export function withNetbird(status: StatusData): StatusData {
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
	W.last = { at: Date.now(), ...part };
	return part;
}

/**
 * One NetBird management API round trip: calls `peers` once and answers the fresh state part together with the
 * peer list (empty when unset or unreachable) — never a thrown fetch error: an unreachable server or a refused
 * token comes back as `unreachable` with netbird.ts's own plain sentence naming it.
 */
export async function netbirdSnapshotNow(): Promise<{
	readonly part: NetbirdCore;
	readonly list: NetbirdPeerData[];
}> {
	const config = readNetbirdConfig();
	if (config === undefined) {
		const part = netbirdRemember({ state: "unset", url: "", error: "", peers: 0, self: null });
		return { part, list: [] };
	}
	const url = originOnly(config.url);
	try {
		const peers = await netbirdApi(config).peers();
		const part = netbirdRemember({
			state: "ready",
			url,
			error: "",
			peers: peers.length,
			self: netbirdSelfOf(peers),
		});
		return { part, list: peers };
	} catch (failure) {
		const part = netbirdRemember({
			state: "unreachable",
			url,
			error: String((failure as Error).message ?? failure).slice(0, 300),
			peers: 0,
			self: null,
		});
		return { part, list: [] };
	}
}

/**
 * Calls the NetBird management API now and answers its fresh state part — never a thrown fetch error: an
 * unreachable server or a refused token comes back as `unreachable` with netbird.ts's own plain sentence naming it.
 */
export async function netbirdCheckNow(): Promise<NetbirdCore> {
	return (await netbirdSnapshotNow()).part;
}

/** The NetBird network's peers; the read itself brings the last known check up to date. */
export async function netbirdPeersNow(): Promise<NetbirdPeerData[]> {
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
export async function netbirdSetupKeyNow(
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
export async function netbirdRemovePeerNow(peer: string): Promise<null> {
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
export async function netbirdConfigureNow(input: {
	readonly url: string;
	readonly token: string;
}): Promise<NetbirdCore> {
	writeNetbirdConfig({ url: input.url.trim(), token: input.token });
	return await netbirdCheckNow();
}

/** Forgets the NetBird configuration (the token with it) and the last known check with it. */
export function netbirdClearNow(): NetbirdCore {
	clearNetbirdConfig();
	W.last = undefined;
	return { state: "unset", url: "", error: "", peers: 0, self: null };
}

/**
 * Puts the NetBird door where the last known check says it stands: open on this Pi's own NetBird address while a
 * configuration is saved, the check said `ready` and this Pi's own peer was found (its address may have changed —
 * the door rebinds); closed otherwise. The door's admitted host follows it in the store, and the fresh NetBird part
 * (door state included) is the answer. Never a call of NetBird's own and never a throw: a door that cannot bind
 * answers its plain `error` instead. The Pi's current port is passed in by the server.
 */
export async function reconcileNetbirdDoor(ctx: Ctx<PiRoamPrincipal>, port: number): Promise<NetbirdStatusData> {
	const last = W.last;
	const self = last?.self ?? null;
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
