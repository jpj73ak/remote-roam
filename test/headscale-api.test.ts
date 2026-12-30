// Headscale Phase 2 on a whole test server: the access kind's Headscale wiring (0.30 API) against a stand-in on a
// real port (`node:http`: the `/api/v2` paths, bearer auth, wire shapes) with the API key in the cache's own temp
// dir and a fake `tailscale` on PATH whose `debug prefs` points the client at the stand-in. The API key is never
// answered; a minted join key's plain text is answered at its mint alone and kept nowhere; the ledger keeps the
// key's id, never its text; revoking a key row deletes the key on Headscale; devices list, approve and remove.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, testServer } from "@earendil-works/pi-roam/v1/testing";
import {
	ACCESS_KIND,
	AccessKind,
	type HeadscaleDeviceData,
	type HeadscaleKeyAnswerData,
	type HeadscaleSnapshotData,
	type HeadscaleStatusData,
	type LedgerEntryData,
	type LinkId,
} from "../contract.ts";
import { clearHeadscaleConfig, readHeadscaleConfig } from "../headscale.ts";

const TOKEN = "hskey-api-stand-in-key-0123456789";

// The tests' own cache: a temp dir, so the real cache is never touched.
const DIR = mkdtempSync(join(tmpdir(), "headscale-server-"));
const CACHE = join(DIR, "cache");
const BIN = join(DIR, "bin");
mkdirSync(BIN, { recursive: true });
const LOG = join(DIR, "tailscale-calls.log");
const CONTROL_FILE = join(DIR, "control.txt");
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
const previousPath = process.env.PATH;
process.env.REMOTE_ROAM_CACHE = CACHE;
delete process.env.TAILSCALE_ROAM_CACHE;

/** Writes the fake `tailscale`: `debug prefs` answers the ControlURL in control.txt; the rest is quiet. */
function fakeTailscale(controlUrl: string): void {
	writeFileSync(CONTROL_FILE, controlUrl);
	writeFileSync(
		join(BIN, "tailscale"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "${LOG}"
case "$1" in
  debug)
    case "$2" in
      prefs) printf '{"ControlURL":"%s"}\\n' "$(cat "${CONTROL_FILE}")" ;;
    esac ;;
  status) printf '{"BackendState":"Running","Self":{"DNSName":"pi.hs.example."},"CurrentTailnet":{"MagicDNSSuffix":"hs.example"},"Peer":{}}\\n' ;;
  serve) printf '{}\\n' ;;
esac
exit 0
`,
	);
	chmodSync(join(BIN, "tailscale"), 0o755);
	process.env.PATH = `${BIN}:${previousPath ?? ""}`;
}

after(async () => {
	// Clear the temp cache's config BEFORE restoring the real cache path — or the clear would hit the real file.
	clearHeadscaleConfig();
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	process.env.PATH = previousPath;
	rmSync(DIR, { recursive: true, force: true });
});

// --- The stand-in Headscale 0.30 API (the real one's `/api/v2` paths, wire shapes and auth) ---------------------

type StandinDevice = {
	id: string;
	name: string;
	addresses: string[];
	user: string;
	connectedToControl: boolean;
	lastSeen: string;
	authorized: boolean;
	os: string;
};

type StandinKey = {
	id: string;
	key: string;
	description: string;
	created: string;
	expires: string;
	revoked: boolean;
	invalid: boolean;
	expirySeconds: number;
	capabilities: {
		devices: { create: { reusable: boolean; ephemeral: boolean; preauthorized: boolean; tags: string[] } };
	};
};

type Standin = {
	server: Server;
	port: number;
	url: string;
	devices: StandinDevice[];
	keys: StandinKey[];
	approvalOn: boolean;
	httpsEnabled: boolean;
	requests: { method: string; path: string; body?: unknown }[];
};

function defaultDevices(): StandinDevice[] {
	return [
		{
			id: "1",
			name: "ann-laptop.hs.example",
			addresses: ["100.64.0.1", "fd7a:115c:a1e0::1"],
			user: "ann",
			connectedToControl: true,
			lastSeen: "2026-01-02T03:04:05Z",
			authorized: true,
			os: "linux",
		},
		{
			id: "2",
			name: "member-phone.hs.example",
			addresses: ["100.64.0.2"],
			user: "member",
			connectedToControl: false,
			lastSeen: "",
			authorized: true,
			os: "android",
		},
	];
}

function startStandin(devices: StandinDevice[] = defaultDevices()): Promise<Standin> {
	const standin: Standin = {
		server: undefined as unknown as Server,
		port: 0,
		url: "",
		devices,
		keys: [],
		approvalOn: true,
		httpsEnabled: true,
		requests: [],
	};
	let nextKey = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://standin");
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			let body: unknown;
			try {
				body = rawBody === "" ? undefined : JSON.parse(rawBody);
			} catch {
				body = rawBody;
			}
			standin.requests.push({
				method: req.method ?? "",
				path: url.pathname,
				...(body === undefined ? {} : { body }),
			});
			const send = (status: number, answer: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(answer === null ? "null" : JSON.stringify(answer));
			};
			if (req.headers.authorization !== `Bearer ${TOKEN}`) {
				return send(401, { message: "invalid API key", status: 401 });
			}
			const p = url.pathname;
			if (req.method === "GET" && p === "/api/v2/tailnet/-/devices") {
				return send(200, { devices: standin.devices });
			}
			if (req.method === "GET" && p === "/api/v2/tailnet/-/settings") {
				return send(200, {
					devicesApprovalOn: standin.approvalOn,
					httpsEnabled: standin.httpsEnabled,
					aclsExternallyManagedOn: false,
				});
			}
			let m = /^\/api\/v2\/device\/([^/]+)$/.exec(p);
			if (req.method === "DELETE" && m !== null) {
				const before = standin.devices.length;
				standin.devices = standin.devices.filter((device) => device.id !== decodeURIComponent(m![1]));
				if (standin.devices.length === before) return send(404, { message: "not found", status: 404 });
				return send(200, {});
			}
			m = /^\/api\/v2\/device\/([^/]+)\/authorized$/.exec(p);
			if (req.method === "POST" && m !== null) {
				const device = standin.devices.find((one) => one.id === decodeURIComponent(m![1]));
				if (device === undefined) return send(404, { message: "not found", status: 404 });
				device.authorized = (body as { authorized?: unknown } | undefined)?.authorized === true;
				return send(200, null);
			}
			if (req.method === "POST" && p === "/api/v2/tailnet/-/keys") {
				const input = (body ?? {}) as {
					description?: string;
					expirySeconds?: number;
					capabilities?: {
						devices?: {
							create?: { reusable?: boolean; ephemeral?: boolean; preauthorized?: boolean; tags?: string[] };
						};
					};
				};
				if (typeof input.description === "string" && input.description.length > 50) {
					return send(400, { message: "description too long", status: 400 });
				}
				if (!Number.isFinite(input.expirySeconds) || (input.expirySeconds ?? 0) <= 0) {
					return send(400, { message: "expirySeconds is required", status: 400 });
				}
				nextKey += 1;
				const seconds = input.expirySeconds ?? 0;
				const create = input.capabilities?.devices?.create ?? {};
				const key: StandinKey = {
					id: String(nextKey),
					key: `hskey-auth-stand-in-${nextKey}`,
					description: input.description ?? "",
					created: new Date().toISOString(),
					expires: new Date(Date.now() + seconds * 1000).toISOString(),
					revoked: false,
					invalid: false,
					expirySeconds: seconds,
					capabilities: {
						devices: {
							create: {
								reusable: create.reusable === true,
								ephemeral: create.ephemeral === true,
								preauthorized: create.preauthorized === true,
								tags: create.tags ?? [],
							},
						},
					},
				};
				standin.keys.push(key);
				return send(200, key);
			}
			m = /^\/api\/v2\/tailnet\/-\/keys\/([^/]+)$/.exec(p);
			if (req.method === "DELETE" && m !== null) {
				const key = standin.keys.find((one) => one.id === decodeURIComponent(m![1]));
				if (key === undefined) return send(404, { message: "not found", status: 404 });
				if (key.revoked) return send(200, {});
				key.revoked = true;
				return send(200, {});
			}
			return send(404, { message: "not found", status: 404 });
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

/** Configures the access thing against `standin` (fake tailscale prefs pointing there) and answers the check. */
async function configureAt(
	access: Awaited<ReturnType<typeof accessOf>>,
	standin: Standin,
	token = TOKEN,
): Promise<HeadscaleStatusData> {
	fakeTailscale(standin.url);
	return (await access.headscaleConfigure!({ token }, context)) as HeadscaleStatusData;
}

// --- The tests ----------------------------------------------------------------

it("unset: no API key — the check answers unset, and devices and join keys refuse plainly", async () => {
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await access.headscaleClear!({}, context);
		const part = (await access.headscaleCheck!({}, context)) as HeadscaleStatusData;
		assert.deepEqual(part, {
			state: "unset",
			url: "",
			error: "",
			devices: 0,
			approvalOn: false,
			httpsEnabled: false,
		});
		await assert.rejects(access.headscaleDevices!({}, context), /Headscale is not set up/);
		await assert.rejects(access.headscaleJoinKey!({ intendedFor: "Guest" }, context), /Headscale is not set up/);
	} finally {
		await server.close(context);
	}
});

it("configure: the API key never answered, the state ready with the URL, device count, approval and HTTPS flags; devices mapped", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const ready = await configureAt(access, standin);
		assert.equal(ready.state, "ready");
		assert.equal(ready.url, standin.url);
		assert.equal(ready.error, "");
		assert.equal(ready.devices, 2);
		assert.equal(ready.approvalOn, true);
		assert.equal(ready.httpsEnabled, true);
		assert.ok(!JSON.stringify(ready).includes(TOKEN), "the API key is never in an answer");
		// The key lives only in its own private file.
		assert.equal(readHeadscaleConfig()?.token, TOKEN);
		assert.equal(readHeadscaleConfig()?.url, standin.url);
		assert.equal(statSync(join(CACHE, "headscale.json")).mode & 0o777, 0o600);
		assert.ok(
			!readFileSync(join(CACHE, "headscale.json"), "utf8").includes("hskey-auth-"),
			"no join key in the file",
		);

		const devices = (await access.headscaleDevices!({}, context)) as readonly HeadscaleDeviceData[];
		assert.equal(devices.length, 2);
		const ann = devices.find((device) => device.id === "1")!;
		assert.equal(ann.name, "ann-laptop.hs.example");
		assert.equal(ann.address, "100.64.0.1", "the IPv4 address from the addresses list");
		assert.equal(ann.user, "ann");
		assert.equal(ann.online, true);
		assert.equal(ann.lastSeen, "2026-01-02T03:04:05Z");
		assert.equal(ann.authorized, true);
		assert.equal(ann.os, "linux");
		const member = devices.find((device) => device.id === "2")!;
		assert.equal(member.online, false);
		assert.equal(member.lastSeen, "");
		assert.equal(member.authorized, true);

		// headscaleSnapshot answers the fresh part and the mapped devices in one devices+settings round trip.
		const before = standin.requests.length;
		const snapshot = (await access.headscaleSnapshot!({}, context)) as HeadscaleSnapshotData;
		assert.equal(snapshot.part.state, "ready");
		assert.equal(snapshot.part.devices, 2);
		assert.equal(snapshot.list.length, 2);
		assert.equal(snapshot.list.find((device) => device.id === "1")?.name, "ann-laptop.hs.example");
		const added = standin.requests.slice(before);
		assert.equal(added.filter((req) => req.path === "/api/v2/tailnet/-/devices").length, 1);
		assert.equal(added.filter((req) => req.path === "/api/v2/tailnet/-/settings").length, 1);

		// Clearing forgets the API key: unset again, the file gone.
		const cleared = (await access.headscaleClear!({}, context)) as HeadscaleStatusData;
		assert.equal(cleared.state, "unset");
		assert.equal(cleared.url, "");
		assert.equal(existsSync(join(CACHE, "headscale.json")), false);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("configure is refused when the Pi's tailscale client is not joined to Headscale; a wrong API key reads unreachable", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		fakeTailscale("https://controlplane.tailscale.com");
		await assert.rejects(access.headscaleConfigure!({ token: TOKEN }, context), /not joined to Headscale/);

		// A key the server refuses: unreachable, its plain sentence names the server, nothing thrown.
		fakeTailscale(standin.url);
		const refused = (await access.headscaleConfigure!(
			{ token: "hskey-api-wrong-key-000000" },
			context,
		)) as HeadscaleStatusData;
		assert.equal(refused.state, "unreachable");
		assert.equal(refused.url, standin.url);
		assert.match(refused.error, /refused the API key \(HTTP 401\)/);
		assert.ok(refused.error.includes(standin.url));
		await assert.rejects(access.headscaleDevices!({}, context), /refused the API key/);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("a join key: one-off, preapproved, Pi — <who> (described within 50 chars), 7 days; plain key + command answered once; the ledger keeps the key's id only", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const minted = (await access.headscaleJoinKey!({ intendedFor: "Guest" }, context)) as HeadscaleKeyAnswerData;
		assert.equal(minted.label, "Pi — Guest");
		assert.equal(minted.url, standin.url);
		assert.equal(minted.key, "hskey-auth-stand-in-1");
		assert.equal(minted.command, `tailscale up --login-server ${standin.url} --authkey hskey-auth-stand-in-1`);
		assert.ok(minted.expiresAt > Date.now() + 6 * 86_400_000, "the key dies a week out");
		assert.ok(!JSON.stringify(minted).includes(TOKEN), "the API key is never in the answer");

		// The mint request, as the stand-in read it: one-off, preapproved, a week as seconds, the description.
		const posted = standin.requests.find((one) => one.method === "POST" && one.path === "/api/v2/tailnet/-/keys")!;
		const body = posted.body as {
			description: string;
			expirySeconds: number;
			capabilities: { devices: { create: Record<string, unknown> } };
		};
		assert.equal(body.description, "Pi — Guest");
		assert.equal(body.expirySeconds, 7 * 86_400);
		assert.equal(body.capabilities.devices.create.reusable, false);
		assert.equal(body.capabilities.devices.create.ephemeral, false);
		assert.equal(body.capabilities.devices.create.preauthorized, true);
		assert.deepEqual(body.capabilities.devices.create.tags, []);

		// The ledger row: a live headscale-key row on the headscale channel, the server's origin, the key's id.
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		const row = entries[0];
		assert.equal(row.purpose, "headscale-key");
		assert.equal(row.channel, "headscale");
		assert.equal(row.intendedFor, "Pi — Guest");
		assert.equal(row.origin, standin.url);
		assert.equal(row.headscaleKey, "1");
		assert.equal(row.state, "live");
		assert.ok(row.expiresAt !== null && row.expiresAt > Date.now() + 6 * 86_400_000);
		assert.ok(!JSON.stringify(row).includes(minted.key), "the plain key is never in the ledger");
		assert.ok(!JSON.stringify(row).includes(TOKEN), "the API key is never in the ledger");

		// Another with a long name: the description is capped at Headscale's 50 characters, days can be chosen.
		const longName = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
		const long = (await access.headscaleJoinKey!(
			{ intendedFor: longName, days: 30 },
			context,
		)) as HeadscaleKeyAnswerData;
		assert.equal(long.label.length, 50);
		assert.equal(long.label.startsWith("Pi — ABCDEFGH"), true);
		const second = standin.requests.filter(
			(one) => one.method === "POST" && one.path === "/api/v2/tailnet/-/keys",
		)[1];
		assert.equal((second.body as { expirySeconds: number }).expirySeconds, 30 * 86_400);
		assert.equal((second.body as { description: string }).description.length, 50);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("revoking a join key row deletes the key on Headscale and marks the row revoked; the key row's history can then be removed", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		await configureAt(access, standin);
		const minted = (await access.headscaleJoinKey!({ intendedFor: "Guest" }, context)) as HeadscaleKeyAnswerData;
		const revoked = (await access.revokeLink!({ link: minted.link as LinkId }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked");
		const deleted = standin.requests.find(
			(one) => one.method === "DELETE" && one.path === "/api/v2/tailnet/-/keys/1",
		);
		assert.notEqual(deleted, undefined, "the key was deleted on Headscale");
		assert.equal(standin.keys[0].revoked, true);
		// Revoking it again is refused (not live any more); deleting the now-revoked history row is allowed.
		await assert.rejects(access.revokeLink!({ link: minted.link as LinkId }, context), /not live any more/);
		await access.removeLink!({ link: minted.link as LinkId }, context);
		assert.equal(((await access.ledger!({}, context)) as readonly LedgerEntryData[]).length, 0);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("devices: approve/unapprove and remove by id or a unique name; ambiguous or unknown names refused in plain words", async () => {
	const standin = await startStandin([
		...defaultDevices(),
		{
			id: "3",
			name: "twin.hs.example",
			addresses: ["100.64.0.3"],
			user: "twin",
			connectedToControl: false,
			lastSeen: "",
			authorized: false,
			os: "linux",
		},
		{
			id: "4",
			name: "twin.hs.example.other",
			addresses: ["100.64.0.4"],
			user: "twin",
			connectedToControl: false,
			lastSeen: "",
			authorized: false,
			os: "linux",
		},
	]);
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const ready = await configureAt(access, standin);
		assert.equal(ready.devices, 4);

		// Unapprove ann by id, approve her again by name (the MagicDNS label before the first dot).
		await access.headscaleAuthorizeDevice!({ device: "1", authorized: false }, context);
		assert.equal(standin.devices.find((one) => one.id === "1")?.authorized, false);
		const authCall = standin.requests.find(
			(one) => one.method === "POST" && one.path === "/api/v2/device/1/authorized",
		);
		assert.deepEqual(authCall?.body, { authorized: false });
		await access.headscaleAuthorizeDevice!({ device: "ann-laptop", authorized: true }, context);
		assert.equal(standin.devices.find((one) => one.id === "1")?.authorized, true);

		// Remove member-phone by its short name.
		await access.headscaleRemoveDevice!({ device: "member-phone" }, context);
		assert.equal(
			standin.devices.some((one) => one.id === "2"),
			false,
		);
		assert.equal(
			standin.requests.some((one) => one.method === "DELETE" && one.path === "/api/v2/device/2"),
			true,
			"the device was deleted on Headscale",
		);

		// A name matching two devices is refused, naming it; a name matching none too.
		await assert.rejects(access.headscaleRemoveDevice!({ device: "twin" }, context), (error: Error) => {
			assert.match(error.message, /"twin" matches 2 Headscale devices/);
			return true;
		});
		await assert.rejects(
			access.headscaleAuthorizeDevice!({ device: "nobody", authorized: true }, context),
			(error: Error) => {
				assert.match(error.message, /No Headscale device matches "nobody"/);
				return true;
			},
		);
		const devices = (await access.headscaleDevices!({}, context)) as readonly HeadscaleDeviceData[];
		assert.equal(devices.length, 3);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("an unreachable server: the check answers unreachable naming the URL; devices refuse plainly; the check never throws", async () => {
	const standin = await startStandin();
	const dead = standin.url;
	await stopStandin(standin);
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		fakeTailscale(dead);
		// Config points at the dead stand-in (saved without a check, as a restart would find it).
		mkdirSync(CACHE, { recursive: true, mode: 0o700 });
		writeFileSync(join(CACHE, "headscale.json"), JSON.stringify({ url: dead, token: TOKEN }), { mode: 0o600 });
		const part = (await access.headscaleCheck!({}, context)) as HeadscaleStatusData;
		assert.equal(part.state, "unreachable");
		assert.equal(part.url, dead);
		assert.match(part.error, /is not reachable/, "the error names the server URL");
		await assert.rejects(access.headscaleDevices!({}, context), (error: Error) => {
			assert.match(error.message, /is not reachable/);
			assert.ok(error.message.includes(dead));
			return true;
		});
		await assert.rejects(access.headscaleJoinKey!({ intendedFor: "Guest" }, context), /is not reachable/);
	} finally {
		clearHeadscaleConfig();
		await server.close(context);
	}
});
