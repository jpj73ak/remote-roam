// NetBird's client (`netbird.ts`) against a stand-in management API on a real port: `node:http` serving the
// paths the real one serves (`/api/peers`, `/api/setup-keys`), with the service-user configuration in
// `$TAILSCALE_ROAM_CACHE`'s own temp dir — read, write (0600), clear, and the plain-words refusals. The plain
// key is answered at the mint alone; no answer after it may carry one.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import {
	clearNetbirdConfig,
	type NetbirdConfig,
	netbirdApi,
	readNetbirdConfig,
	writeNetbirdConfig,
} from "../netbird.ts";

const TOKEN = "nbp_stand_in_token_123456";
const WRONG = "nbp_wrong_token_000000";

// The tests' own cache: a temp dir, so the real cache is never touched.
const DIR = mkdtempSync(join(tmpdir(), "netbird-api-"));
const CACHE = join(DIR, "cache");
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE;
delete process.env.TAILSCALE_ROAM_CACHE;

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

/** The stand-in management API: the real one's paths, auth, and answers (masked keys outside the mint). */
function startStandin(): Promise<Standin> {
	const standin: Standin = {
		server: undefined as unknown as Server,
		port: 0,
		url: "",
		peers: [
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
		],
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
					return send(400, {
						message:
							"usage_limit is not valid for a one-off setup key, which can be used once; use type reusable for a key that can be used more than once",
					});
				}
				const id = `ck${standin.keys.length + 1}`;
				const plain = `A6160-PLAIN-${id}`;
				standin.plains.set(id, plain);
				const key: StandinKey = {
					id,
					name,
					type,
					expires: new Date(Date.now() + expiresIn * 1000).toISOString(),
					revoked: false,
					valid: true,
					state: "valid",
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

let standin: Standin;

before(async () => {
	standin = await startStandin();
});

after(async () => {
	await new Promise<void>((resolve) => standin.server.close(() => resolve()));
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(DIR, { recursive: true, force: true });
});

/** The client for the stand-in, with the token it accepts. */
function client(): ReturnType<typeof netbirdApi> {
	return netbirdApi({ url: standin.url, token: TOKEN });
}

it("config: missing reads undefined, write then read round-trips at 0600, clear forgets", () => {
	assert.equal(readNetbirdConfig(), undefined, "no file yet is no configuration");
	const config: NetbirdConfig = { url: "https://netbird.example.com", token: TOKEN };
	writeNetbirdConfig(config);
	assert.deepEqual(readNetbirdConfig(), config);
	const mode = statSync(join(CACHE, "netbird.json")).mode & 0o777;
	assert.equal(mode, 0o600, "the token's file is private to the server's user");
	clearNetbirdConfig();
	assert.equal(readNetbirdConfig(), undefined);
	assert.equal(existsSync(join(CACHE, "netbird.json")), false);
});

it("config: an empty url or token reads as unset; a bad url or token is refused with a plain reason", () => {
	writeFileSync(join(CACHE, "netbird.json"), JSON.stringify({ url: "https://netbird.example.com", token: "" }), {
		mode: 0o600,
	});
	assert.equal(readNetbirdConfig(), undefined, "an empty token counts as unset");
	assert.throws(() => writeNetbirdConfig({ url: "http://netbird.example.com", token: TOKEN }), /must be https/);
	assert.throws(() => writeNetbirdConfig({ url: "netbird.example.com", token: TOKEN }), /not an address/);
	assert.throws(() => writeNetbirdConfig({ url: "https://netbird.example.com", token: "short" }), /token/);
});

it("test(): reaches the stand-in, proves the token, counts the peers", async () => {
	const answer = await client().test();
	assert.equal(answer.url, standin.url);
	assert.equal(answer.peers, 2);
});

it("peers(): maps the API's fields onto ours (ip → address, last_seen, user_id, group names)", async () => {
	const peers = await client().peers();
	assert.equal(peers.length, 2);
	const ann = peers.find((peer) => peer.id === "peer_a")!;
	assert.equal(ann.name, "ann-laptop");
	assert.equal(ann.address, "100.90.0.1", "the peer's NetBird IP is its address");
	assert.equal(ann.connected, true);
	assert.equal(ann.lastSeen, "2026-01-02T03:04:05Z");
	assert.equal(ann.user, "auth0|ann");
	assert.deepEqual(ann.groups, ["laptops", "everyone"]);
	const member = peers.find((peer) => peer.id === "peer_b")!;
	assert.equal(member.connected, false);
	assert.equal(member.lastSeen, "", "a peer never seen says so with an empty string");
	assert.deepEqual(member.groups, []);
});

it("createSetupKey(): answers the plain key once; every answer after the mint keeps it out", async () => {
	const minted = await client().createSetupKey({
		name: "Guest's key",
		expiresInDays: 7,
		usageLimit: 1,
		autoGroups: ["grp-test"],
	});
	assert.notEqual(minted.plainKey, "");
	assert.ok(minted.expiresAt > Date.now() + 6 * 86_400_000, "the key dies a week out");
	// The mint request, as the stand-in read it: one-off, days as seconds, the groups along.
	const posted = standin.requests.find((one) => one.method === "POST" && one.path === "/api/setup-keys")!;
	const body = posted.body as Record<string, unknown>;
	assert.equal(body.type, "one-off");
	assert.equal(body.expires_in, 7 * 86_400);
	assert.equal(body.usage_limit, 1);
	assert.deepEqual(body.auto_groups, ["grp-test"]);
	// The plain key lives in the mint's answer alone: the list and the key's own page never carry it.
	const list = await fetch(`${standin.url}/api/setup-keys`, {
		headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" },
	});
	const listed = await list.text();
	assert.ok(!listed.includes(minted.plainKey), "the key list never answers the plain key");
	const one = await fetch(`${standin.url}/api/setup-keys/${minted.id}`, {
		headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" },
	});
	assert.ok(!(await one.text()).includes(minted.plainKey), "the key's own page never answers the plain key");
	// And the minted key reads as any other: never revoked, one use.
	const keys = await client().setupKeys();
	const mine = keys.find((key) => key.id === minted.id)!;
	assert.equal(mine.name, "Guest's key");
	assert.equal(mine.revoked, false);
	assert.equal(mine.usageLimit, 1);
	assert.equal(mine.usedTimes, 0);
	assert.ok(Math.abs(mine.expiresAt - minted.expiresAt) < 2000, "the list agrees with the mint on when it dies");
});

it("revokeSetupKey(): flips the key revoked; a second revoke and a gone key both succeed (already as good as dead)", async () => {
	const minted = await client().createSetupKey({ name: "Door key", expiresInDays: 1, usageLimit: 0 });
	const api = client();
	await api.revokeSetupKey(minted.id);
	assert.equal(standin.keys.find((key) => key.id === minted.id)!.revoked, true);
	assert.equal((await api.setupKeys()).find((key) => key.id === minted.id)!.revoked, true);
	// Our chosen second-revoke behavior: revoking again is no error, and neither is a key already gone.
	await api.revokeSetupKey(minted.id);
	await api.revokeSetupKey("ck999");
	assert.equal(standin.keys.find((key) => key.id === minted.id)!.revoked, true, "still revoked, not un-revoked");
});

it("removePeer(): the peer is gone from the stand-in; a peer that is already gone is not an error", async () => {
	const api = client();
	await api.removePeer("peer_b");
	assert.equal(
		standin.peers.find((peer) => peer.id === "peer_b"),
		undefined,
	);
	assert.equal((await api.peers()).length, 1);
	// Already gone is what the caller wanted (matching Headscale's remove semantics): no error.
	await api.removePeer("peer_b");
});

it("a stopped server: the error names the URL and says it is not reachable", async () => {
	const dead = await startStandin();
	const url = dead.url;
	await new Promise<void>((resolve) => dead.server.close(() => resolve()));
	await assert.rejects(netbirdApi({ url, token: TOKEN }).test(), (error: Error) => {
		assert.ok(error.message.includes(url), "the complaint names the management URL");
		assert.match(error.message, /is not reachable/);
		assert.match(error.message, /ECONNREFUSED/);
		return true;
	});
});

it("a wrong token: the error says to check the service-user token", async () => {
	await assert.rejects(netbirdApi({ url: standin.url, token: WRONG }).test(), (error: Error) => {
		assert.match(error.message, /refused the token: check the service-user token \(HTTP 401\)/);
		assert.ok(error.message.includes(standin.url));
		return true;
	});
});
