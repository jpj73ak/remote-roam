// NetBird (self-hosted) on a whole test server: the access kind's NetBird wiring against a stand-in management API
// on a real port (`node:http`, the real one's paths and auth, in-memory state) with the configuration in
// `$TAILSCALE_ROAM_CACHE`'s own temp dir. The service-user token is never answered; a minted setup key's plain text
// is answered at its mint alone and kept nowhere; the ledger keeps the key's id, never its text; revoking a key row
// revokes the key in NetBird (a joined device stays joined until its peer is removed); rows from before the NetBird
// field keep reading.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { hostname as osHostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, testServer } from "@earendil-works/pi-roam/v1/testing";
import {
	ACCESS_KIND,
	AccessKind,
	type LedgerEntryData,
	type LinkId,
	type NetbirdPeerData,
	type NetbirdSnapshotData,
	type NetbirdStatusData,
	type StatusData,
} from "../contract.ts";
import { clearNetbirdConfig, readNetbirdConfig, writeNetbirdConfig } from "../netbird.ts";

const TOKEN = "nbp_stand_in_token_123456";

// The tests' own cache: a temp dir, so the real cache is never touched.
const DIR = mkdtempSync(join(tmpdir(), "netbird-server-"));
const CACHE = join(DIR, "cache");
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE;
delete process.env.TAILSCALE_ROAM_CACHE;

after(async () => {
	// Clear the temp cache's config BEFORE restoring the real cache path — or the clear would hit the real file.
	clearNetbirdConfig();
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(DIR, { recursive: true, force: true });
});

// --- The stand-in management API (the real one's paths, auth and answers) -------------------

/** One peer of the stand-in's state, with the real API's field spellings. */
type StandinPeer = {
	id: string;
	name: string;
	ip: string;
	connected: boolean;
	last_seen: string;
	user_id: string;
	groups: { id: string; name: string }[];
	dns_label: string;
};

/** One setup key of the stand-in's state (never the plain key itself — that lives in `plains` alone). */
type StandinKey = {
	id: string;
	name: string;
	type: string;
	expires: string;
	revoked: boolean;
	valid: boolean;
	state: string;
	used_times: number;
	usage_limit: number;
	auto_groups: string[];
};

type Standin = {
	server: Server;
	port: number;
	url: string;
	peers: StandinPeer[];
	keys: StandinKey[];
	/** The plain keys ever minted, kept only here: the mint's answer alone may carry one. */
	plains: Map<string, string>;
	/** What the stand-in was asked, for the request-shape assertions. */
	requests: { method: string; path: string; body?: unknown }[];
};

/** The stand-in's default peers: two named ones and one carrying this host's own name. */
function defaultPeers(): StandinPeer[] {
	return [
		{
			id: "peer_a",
			name: "ann-laptop",
			ip: "100.90.0.1",
			connected: true,
			last_seen: "2026-01-02T03:04:05Z",
			user_id: "auth0|ann",
			groups: [
				{ id: "g1", name: "laptops" },
				{ id: "g2", name: "everyone" },
			],
			dns_label: "ann-laptop.netbird.self",
		},
		{
			id: "peer_b",
			name: "member-phone",
			ip: "100.90.0.2",
			connected: false,
			last_seen: "",
			user_id: "auth0|member",
			groups: [],
			dns_label: "",
		},
		{
			id: "peer_self",
			name: osHostname(),
			ip: "100.90.0.3",
			connected: true,
			last_seen: "2026-01-02T03:04:06Z",
			user_id: "auth0|pi",
			groups: [{ id: "g2", name: "everyone" }],
			dns_label: `${osHostname()}.netbird.self`,
		},
	];
}

/** The stand-in management API, with the real one's auth, paths, field spellings and expiry bounds. */
function startStandin(peers: StandinPeer[] = defaultPeers()): Promise<Standin> {
	const standin: Standin = {
		server: undefined as unknown as Server,
		port: 0,
		url: "",
		peers,
		keys: [],
		plains: new Map(),
		requests: [],
	};
	const masked = (key: StandinKey) => ({ ...key, key: "A6160****" });
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://standin");
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			let body: unknown;
			if (raw !== "") {
				try {
					body = JSON.parse(raw);
				} catch {
					return send(400, { message: "couldn't parse JSON request" });
				}
			}
			standin.requests.push({ method: req.method ?? "", path: url.pathname, body });
			if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "token is not valid" });
			const keyId = /^\/api\/setup-keys\/([^/]+)$/.exec(url.pathname)?.[1];
			const peerId = /^\/api\/peers\/([^/]+)$/.exec(url.pathname)?.[1];
			if (req.method === "GET" && url.pathname === "/api/peers") return send(200, standin.peers);
			if (req.method === "DELETE" && peerId !== undefined) {
				const at = standin.peers.findIndex((peer) => peer.id === peerId);
				if (at < 0) return send(404, { message: "peer not found" });
				standin.peers.splice(at, 1);
				return send(200, {});
			}
			if (req.method === "GET" && url.pathname === "/api/setup-keys") {
				return send(200, standin.keys.map(masked));
			}
			if (req.method === "POST" && url.pathname === "/api/setup-keys") {
				const row = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
				const name = typeof row.name === "string" ? row.name : "";
				const type = typeof row.type === "string" ? row.type : "";
				const expiresIn = typeof row.expires_in === "number" ? row.expires_in : -1;
				const usageLimit = typeof row.usage_limit === "number" ? row.usage_limit : -1;
				const autoGroups = Array.isArray(row.auto_groups)
					? row.auto_groups.filter((one): one is string => typeof one === "string")
					: undefined;
				if (name === "" || (type !== "one-off" && type !== "reusable")) {
					return send(400, { message: "setup key name shouldn't be empty; the type is one-off or reusable" });
				}
				if (!Number.isInteger(expiresIn) || expiresIn < 86_400 || expiresIn > 31_536_000) {
					return send(400, { message: "expires_in must be 86400 to 31536000 seconds" });
				}
				if (autoGroups === undefined) return send(400, { message: "setup key AutoGroups field is invalid" });
				if (type === "one-off" && usageLimit > 1) {
					return send(400, { message: "usage_limit is not valid for a one-off setup key" });
				}
				const id = `ck${standin.keys.length + 1}`;
				const plain = `A6160-PLAIN-${id}`;
				standin.plains.set(id, plain);
				// The stand-in's one quirk: a key named "Pi — Past" is answered as already dead, so a ledger row
				// past its own time (history) can be made without waiting out a real day.
				const dead = name === "Pi — Past";
				const key: StandinKey = {
					id,
					name,
					type,
					expires: new Date(Date.now() + (dead ? -1_000 : expiresIn * 1000)).toISOString(),
					revoked: false,
					valid: !dead,
					state: dead ? "expired" : "valid",
					used_times: 0,
					usage_limit: usageLimit === 0 ? 1 : usageLimit,
					auto_groups: autoGroups,
				};
				standin.keys.push(key);
				return send(200, { ...masked(key), key: plain });
			}
			if (req.method === "GET" && keyId !== undefined) {
				const key = standin.keys.find((one) => one.id === keyId);
				return key === undefined ? send(404, { message: "setup key not found" }) : send(200, masked(key));
			}
			if (req.method === "PUT" && keyId !== undefined) {
				const row = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
				const key = standin.keys.find((one) => one.id === keyId);
				if (key === undefined) return send(404, { message: "setup key not found" });
				if (typeof row.revoked !== "boolean" || !Array.isArray(row.auto_groups)) {
					return send(400, { message: "setup key AutoGroups field is invalid" });
				}
				key.revoked = row.revoked;
				key.auto_groups = row.auto_groups.filter((one): one is string => typeof one === "string");
				key.state = key.revoked ? "revoked" : "valid";
				key.valid = !key.revoked;
				return send(200, masked(key));
			}
			return send(404, { message: "not found" });
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			standin.server = server;
			standin.port = port;
			standin.url = `http://127.0.0.1:${port}`;
			resolve(standin);
		});
	});
}

/** Stops one stand-in. */
function stopStandin(standin: Standin): Promise<void> {
	return new Promise((resolve) => standin.server.close(() => resolve()));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The seeded access thing, held by the owner on a test server. */
async function accessOf(server: Awaited<ReturnType<typeof testServer>>) {
	const ownerPrincipal = await owner(server, context);
	const ownerClient = await server.client(ownerPrincipal, context);
	const things = await ownerClient.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" }, context);
	const listed = await things.list.watch(context);
	listed.start(async () => {});
	let row: { thing: string; hidden: boolean } | undefined;
	for (let i = 0; i < 100 && row === undefined; i++) {
		row = (listed.value as { rows: { thing: string; hidden: boolean }[] }).rows.find(
			(candidate) => !candidate.hidden,
		);
		if (row === undefined) await sleep(50);
	}
	await listed.stop();
	assert.notEqual(row, undefined, "the seeded access thing is in Pi");
	return await ownerClient.get(
		AccessKind.contract,
		{ workspace: PI_WORKSPACE, thing: row!.thing as ThingId },
		context,
	);
}

/** One ledger entry by its link id. */
function oneRow(entries: readonly LedgerEntryData[], link: LinkId): LedgerEntryData {
	const row = entries.find((entry) => String(entry.link) === String(link));
	assert.notEqual(row, undefined, "the row is in the ledger");
	return row!;
}

/** Configures the access thing at `standin` (the control tick), answering its fresh state part. */
async function configureAt(access: Awaited<ReturnType<typeof accessOf>>, standin: Standin): Promise<NetbirdStatusData> {
	return (await access.netbirdConfigure!({ url: standin.url, token: TOKEN }, context)) as NetbirdStatusData;
}

// --- The tests ----------------------------------------------------------------

it("unset: no configuration — the status part is unset with no URL, a check is fast (no call of NetBird's own) and peers refuse plainly", async () => {
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const status = (await access.refresh!({}, context)) as StatusData;
		assert.equal(status.netbird?.state, "unset");
		assert.equal(status.netbird?.url, "");
		assert.equal(status.netbird?.peers, 0);
		assert.equal(status.netbird?.self, null);

		const before = Date.now();
		const part = (await access.netbirdCheck!({}, context)) as NetbirdStatusData;
		assert.ok(Date.now() - before < 1_500, "a check with no configuration calls nothing and is fast");
		assert.deepEqual(part, {
			state: "unset",
			url: "",
			error: "",
			peers: 0,
			self: null,
			door: { open: false, origin: "", error: "", visits: [], caFingerprint: "" },
		});

		await assert.rejects(access.netbirdPeers!({}, context), /NetBird is not set up/);
		await assert.rejects(access.netbirdSetupKey!({ intendedFor: "Guest" }, context), /NetBird is not set up/);
	} finally {
		await server.close(context);
	}
});

it("a saved configuration that was never checked reads unchecked; clearing forgets it (unset again)", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		// A configuration saved outside the panel (as a restart finds one): saved, never proven.
		await access.netbirdClear!({}, context);
		writeNetbirdConfig({ url: standin.url, token: TOKEN });
		const status = (await access.refresh!({}, context)) as StatusData;
		assert.equal(status.netbird?.state, "unchecked");
		assert.equal(status.netbird?.url, standin.url);
		assert.equal(status.netbird?.error, "");
		// The token lives only in its own private file.
		assert.equal(readNetbirdConfig()?.token, TOKEN);
		assert.equal(statSync(join(CACHE, "netbird.json")).mode & 0o777, 0o600);

		// Clearing forgets the configuration (the token with it): unset again.
		const cleared = (await access.netbirdClear!({}, context)) as NetbirdStatusData;
		assert.equal(cleared.state, "unset");
		assert.equal(cleared.url, "");
		assert.equal(existsSync(join(CACHE, "netbird.json")), false);
		const after = (await access.refresh!({}, context)) as StatusData;
		assert.equal(after.netbird?.state, "unset");
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("configure through the control tick: the token never answered, the status ready with the URL, the peers count and this host's own peer", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const ready = await configureAt(access, standin);
		assert.equal(ready.state, "ready");
		assert.equal(ready.url, standin.url);
		assert.equal(ready.error, "");
		assert.equal(ready.peers, 3);
		assert.deepEqual(ready.self, { name: osHostname(), address: "100.90.0.3" }, "this host's own peer is found");
		// The stand-in self peer's address is no local address, so the door cannot bind it: closed, with the plain
		// sentence of why (and the check still answers — a door that cannot open never hangs the tick that asked).
		assert.equal(ready.door.open, false, "the door stays closed on an address this machine has not got");
		assert.equal(ready.door.origin, "");
		assert.match(ready.door.error, /could not listen on 100\.90\.0\.3:/);
		assert.ok(!JSON.stringify(ready).includes(TOKEN), "the token is never in an answer");

		// The Status answer carries the last known check: ready, with the URL and the peers count.
		const status = (await access.refresh!({}, context)) as StatusData;
		assert.equal(status.netbird?.state, "ready");
		assert.equal(status.netbird?.url, standin.url);
		assert.equal(status.netbird?.peers, 3);
		assert.deepEqual(status.netbird?.self, { name: osHostname(), address: "100.90.0.3" });

		// netbirdPeers lists and maps the peers (ip → address, last_seen, user, group names, connection).
		const peers = (await access.netbirdPeers!({}, context)) as readonly NetbirdPeerData[];
		assert.equal(peers.length, 3);
		const ann = peers.find((peer) => peer.id === "peer_a")!;
		assert.equal(ann.name, "ann-laptop");
		assert.equal(ann.address, "100.90.0.1");
		assert.equal(ann.connected, true);
		assert.equal(ann.lastSeen, "2026-01-02T03:04:05Z");
		assert.deepEqual(ann.groups, ["laptops", "everyone"]);
		const member = peers.find((peer) => peer.id === "peer_b")!;
		assert.equal(member.connected, false);
		assert.equal(member.lastSeen, "");
		assert.deepEqual(member.groups, []);
		// netbirdSnapshot answers the fresh part and the list in one GET /api/peers round trip.
		const before = standin.requests.filter((req) => req.method === "GET" && req.path === "/api/peers").length;
		const snapshot = (await access.netbirdSnapshot!({}, context)) as NetbirdSnapshotData;
		assert.equal(snapshot.part.state, "ready");
		assert.equal(snapshot.part.peers, 3);
		assert.equal(snapshot.list.length, 3);
		assert.equal(
			standin.requests.filter((req) => req.method === "GET" && req.path === "/api/peers").length,
			before + 1,
			"the snapshot makes one peers API call",
		);
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("a setup key: one-off, named Pi — <who>, 7 days; the plain key answered once; a live ledger row with the key's id, never the key or the token", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const minted = (await access.netbirdSetupKey!({ intendedFor: "Guest" }, context)) as {
			link: LinkId;
			label: string;
			key: string;
			url: string;
			expiresAt: number;
		};
		assert.equal(minted.label, "Pi — Guest");
		assert.equal(minted.url, standin.url);
		assert.ok(minted.expiresAt > Date.now() + 6 * 86_400_000, "the key dies a week out");
		const keyId = [...standin.plains.entries()].find(([, plain]) => plain === minted.key)?.[0];
		assert.notEqual(keyId, undefined, "the plain key is the one the stand-in minted");
		assert.equal(minted.key, standin.plains.get(keyId!));

		// The mint request, as the stand-in read it: one-off, a week as seconds, one use, no groups.
		const posted = standin.requests.find((one) => one.method === "POST" && one.path === "/api/setup-keys")!;
		const body = posted.body as Record<string, unknown>;
		assert.equal(body.type, "one-off");
		assert.equal(body.expires_in, 7 * 86_400);
		assert.equal(body.usage_limit, 1);
		assert.deepEqual(body.auto_groups, []);

		// The ledger row: a live netbird-key row on the netbird door, the management URL's origin, the key's id.
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		const row = entries[0];
		assert.equal(row.purpose, "netbird-key");
		assert.equal(row.channel, "netbird");
		assert.equal(row.intendedFor, "Pi — Guest");
		assert.equal(row.origin, standin.url);
		assert.equal(row.netbirdKey, keyId, "the ledger keeps the key's id");
		assert.equal(row.person, null);
		assert.equal(row.state, "live");
		assert.equal(row.expiresAt, minted.expiresAt);
		const text = JSON.stringify(row);
		assert.ok(!text.includes(minted.key), "the plain key is never kept in the ledger");
		assert.ok(!text.includes(TOKEN), "the token is never kept in the ledger");

		// A second mint with days: 2 asks for two days (one day is NetBird's own floor).
		const short = (await access.netbirdSetupKey!({ intendedFor: "Guest", days: 2 }, context)) as {
			expiresAt: number;
		};
		const second = standin.requests.filter((one) => one.method === "POST" && one.path === "/api/setup-keys").at(-1)!
			.body as Record<string, unknown>;
		assert.equal(second.expires_in, 2 * 86_400);
		assert.ok(short.expiresAt > Date.now() + 1 * 86_400_000 && short.expiresAt < Date.now() + 3 * 86_400_000);
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("revoking the key's ledger row revokes the key in NetBird; the live row is refused until then, then Remove clears it", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const minted = (await access.netbirdSetupKey!({ intendedFor: "Guest" }, context)) as {
			link: LinkId;
			key: string;
		};

		// The live row cannot be removed: revoke it first.
		await assert.rejects(access.removeLink!({ link: minted.link }, context), /still live/);

		const revoked = (await access.revokeLink!({ link: minted.link }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked");
		const keyId = [...standin.plains.entries()].find(([, plain]) => plain === minted.key)?.[0];
		assert.notEqual(keyId, undefined, "the minted key is the stand-in's own");
		assert.equal(standin.keys.find((key) => key.id === keyId)!.revoked, true, "the key is revoked in NetBird");
		await assert.rejects(access.revokeLink!({ link: minted.link }, context), /not live/);

		// A revoked row is history: Remove takes it out of the ledger.
		assert.equal(await access.removeLink!({ link: minted.link }, context), null);
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 0);
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("revoking a setup-key row when NetBird is not set up marks it revoked here, so the row can be removed", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const minted = (await access.netbirdSetupKey!({ intendedFor: "Guest" }, context)) as {
			link: LinkId;
			key: string;
		};
		const keyId = [...standin.plains.entries()].find(([, plain]) => plain === minted.key)?.[0];
		assert.notEqual(keyId, undefined, "the minted key is the stand-in's own");

		// Forget NetBird's configuration: the key row stays live, but there is no management server to call.
		const cleared = (await access.netbirdClear!({}, context)) as NetbirdStatusData;
		assert.equal(cleared.state, "unset");

		const revoked = (await access.revokeLink!({ link: minted.link }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked", "the row is revoked locally without a configuration");
		assert.equal(
			standin.keys.find((key) => key.id === keyId)!.revoked,
			false,
			"no NetBird call is made without a configuration",
		);
		await assert.rejects(access.revokeLink!({ link: minted.link }, context), /not live/);

		// The revoked row is history now: Remove takes it out of the ledger.
		assert.equal(await access.removeLink!({ link: minted.link }, context), null);
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 0);
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("a key past its own time reads expired and clears as history; a joined device stays joined (NetBird's rule, not ours to undo)", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		// The stand-in's quirk: "Pi — Past" is minted as already dead.
		const minted = (await access.netbirdSetupKey!({ intendedFor: "Past" }, context)) as { link: LinkId; key: string };
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const row = oneRow(entries, minted.link);
		assert.equal(row.state, "expired", "a row past its own time reads expired");
		assert.ok(row.expiresAt !== null && row.expiresAt <= Date.now());
		assert.equal(await access.removeLink!({ link: minted.link }, context), null, "an expired row clears as history");
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("remove-peer: by id and by a unique name; a name matching two peers (or none) is refused, naming it", async () => {
	const standin = await startStandin([
		...defaultPeers(),
		{
			id: "twin_1",
			name: "twin",
			ip: "100.90.0.4",
			connected: true,
			last_seen: "",
			user_id: "auth0|x",
			groups: [],
			dns_label: "",
		},
		{
			id: "twin_2",
			name: "twin",
			ip: "100.90.0.5",
			connected: true,
			last_seen: "",
			user_id: "auth0|y",
			groups: [],
			dns_label: "",
		},
	]);
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		assert.equal(standin.peers.length, 5);

		// By id.
		assert.equal(await access.netbirdRemovePeer!({ peer: "peer_b" }, context), null);
		assert.equal(
			standin.peers.find((peer) => peer.id === "peer_b"),
			undefined,
		);

		// By a name that matches exactly one peer.
		assert.equal(await access.netbirdRemovePeer!({ peer: "ann-laptop" }, context), null);
		assert.equal(
			standin.peers.find((peer) => peer.id === "peer_a"),
			undefined,
		);

		// A name matching two peers is refused, naming it; a name matching none too.
		await assert.rejects(access.netbirdRemovePeer!({ peer: "twin" }, context), (error: Error) => {
			assert.match(error.message, /"twin" matches 2 NetBird peers/);
			return true;
		});
		await assert.rejects(access.netbirdRemovePeer!({ peer: "nobody" }, context), (error: Error) => {
			assert.match(error.message, /No NetBird peer matches the name "nobody"/);
			return true;
		});
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});

it("an unreachable server: the check answers unreachable naming the URL, and the status answer keeps the last known check without throwing", async () => {
	const standin = await startStandin();
	const dead = standin.url;
	await stopStandin(standin);
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const part = (await access.netbirdCheck!({}, context)) as NetbirdStatusData;
		assert.equal(part.state, "unreachable");
		assert.equal(part.url, dead);
		assert.match(part.error, /is not reachable/, "the error names the management URL");
		assert.equal(part.peers, 0);
		assert.equal(part.self, null);

		// The peers are refused with the same plain words, not a thrown fetch error.
		await assert.rejects(access.netbirdPeers!({}, context), (error: Error) => {
			assert.match(error.message, /is not reachable/);
			assert.ok(error.message.includes(dead));
			return true;
		});

		// The Status answer carries the last known check and throws nothing — a read never calls NetBird.
		const before = Date.now();
		const status = (await access.refresh!({}, context)) as StatusData;
		const took = Date.now() - before;
		assert.equal(status.netbird?.state, "unreachable");
		assert.equal(status.netbird?.url, dead);
		assert.match(status.netbird?.error ?? "", /is not reachable/);
		assert.ok(took < 10_000, `the status read stays fast (${took}ms), never a fresh call of NetBird's own`);
	} finally {
		await server.close(context);
	}
});

it("ledger rows written before the NetBird field keep reading (its key id simply absent), and relabel still works on them", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		// An invite row — written without netbirdKey, exactly the shape rows from before the field read as.
		await access.inviteLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/old", intendedFor: "Old friend" },
			context,
		);
		await configureAt(access, standin);
		await access.netbirdSetupKey!({ intendedFor: "Guest" }, context);

		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 2);
		const invite = entries.find((entry) => entry.purpose === "invite")!;
		assert.notEqual(invite, undefined);
		assert.equal(invite.intendedFor, "Old friend");
		assert.equal(invite.state, "live");
		assert.equal("netbirdKey" in invite && invite.netbirdKey !== undefined, false, "an old row has no key id");
		const key = entries.find((entry) => entry.purpose === "netbird-key")!;
		assert.equal(typeof key.netbirdKey, "string", "a new netbird row has its key id");

		// The old row still takes a relabel, keeping everything else.
		const relabeled = (await access.relabel!(
			{ link: invite.link, intendedFor: "Real Name (old)" },
			context,
		)) as LedgerEntryData;
		assert.equal(relabeled.intendedFor, "Real Name (old)");
		assert.equal(relabeled.purpose, "invite");
		assert.equal(relabeled.state, "live");
	} finally {
		await server.close(context);
		await stopStandin(standin);
	}
});
