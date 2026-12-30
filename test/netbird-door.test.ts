// The NetBird door on a whole test server: the access kind opens Pi Roam on this Pi's own NetBird address (a
// stand-in peer at 127.0.0.2, a loopback address that is not 127.0.0.1, so it never collides with Pi Roam's own
// listener) behind a leaf certificate signed by the plugin's own local root CA — Pi Roam's page answers there over
// https, a Host the door does not admit is refused, sign-in and invite links travel the door, and the door closes
// when the network no longer knows this Pi (its self peer gone, the management server unreachable, the
// configuration cleared). The CA and leaf keys stay private (0600) in `$TAILSCALE_ROAM_CACHE`'s own temp dir; the
// door is closed after every test so nothing lingers.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import * as https from "node:https";
import { createServer as netCreateServer } from "node:net";
import { hostname as osHostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { type ConnectionOptions, createServer as tlsCreateServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ACCESS_KIND, AccessKind, type LedgerEntryData, type LinkId, type NetbirdStatusData } from "../contract.ts";
import { clearNetbirdConfig } from "../netbird.ts";
import {
	closeNetbirdDoor,
	netbirdDoorAdoptable,
	netbirdDoorCaPem,
	netbirdDoorState,
	openNetbirdDoor,
} from "../netbird-door.ts";

const TOKEN = "nbp_door_token_1234567890";

// The tests' own cache: a temp dir, so the real cache is never touched.
const DIR = mkdtempSync(join(tmpdir(), "netbird-door-"));
const CACHE = join(DIR, "cache");
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE;
delete process.env.TAILSCALE_ROAM_CACHE;

after(async () => {
	await closeNetbirdDoor();
	// Clear the temp cache's config BEFORE restoring the real cache path — or the clear would hit the real file.
	clearNetbirdConfig();
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(DIR, { recursive: true, force: true });
});

// --- The stand-in management API (its peers list is all the door needs) ---------------------

type Standin = {
	server: Server;
	port: number;
	url: string;
	/** What the stand-in was asked (every request, auth included). */
	requests: { method: string; path: string }[];
};

/** The stand-in's peers: this host's own peer at the loopback stand-in address 127.0.0.2, and one other. */
function standinPeers(): unknown[] {
	return [
		{
			id: "peer_self",
			name: osHostname(),
			ip: "127.0.0.2",
			connected: true,
			last_seen: "2026-01-02T03:04:05Z",
			user_id: "auth0|pi",
			groups: [],
			dns_label: `${osHostname()}.netbird.self`,
		},
		{
			id: "peer_ann",
			name: "ann-laptop",
			ip: "100.90.0.1",
			connected: false,
			last_seen: "",
			user_id: "auth0|ann",
			groups: [],
			dns_label: "",
		},
	];
}

/** The stand-in management API: the real one's auth and peers list, nothing else. */
function startStandin(peers: unknown[] = standinPeers()): Promise<Standin> {
	const standin: Standin = {
		server: undefined as unknown as Server,
		port: 0,
		url: "",
		requests: [],
	};
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://standin");
		standin.requests.push({ method: req.method ?? "", path: url.pathname });
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "token is not valid" });
		if (req.method === "GET" && url.pathname === "/api/peers") return send(200, peers);
		return send(404, { message: "not found" });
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

/** The door's own leaf certificate, as the plugin made it in the test cache. */
function doorCert(): Buffer {
	return readFileSync(join(CACHE, "netbird-door", "cert.pem"));
}

/** The door's local root CA certificate, as the plugin made it in the test cache: the only trust anchor these tests
 *  use. */
function doorCa(): Buffer {
	return readFileSync(join(CACHE, "netbird-door", "ca.pem"));
}

/** TLS options trusting the door's local root CA and requiring this door's leaf certificate back. The identity
 *  check is the leaf's fingerprint, not the HTTP Host header (a test sends another Host on purpose). */
function doorTls(): ConnectionOptions {
	const leaf = doorCert();
	const ours = new X509Certificate(leaf).fingerprint256;
	return {
		ca: doorCa(),
		checkServerIdentity: (_host, peer) =>
			peer.fingerprint256 === ours ? undefined : new Error("another certificate answered"),
	};
}

/** One https request through the door, verified against the plugin's own certificate for the address. */
function doorFetch(
	origin: string,
	path: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: string; contentType: string }> {
	return new Promise((resolve, reject) => {
		const request = https.request(`${origin}${path}`, { ...doorTls(), headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					body: Buffer.concat(chunks).toString("utf8"),
					contentType: String(res.headers["content-type"] ?? ""),
				}),
			);
		});
		request.on("error", reject);
		request.end();
	});
}

/** One https POST of JSON through the door, verified against the plugin's own certificate for the address. */
function doorPost(origin: string, path: string, body: unknown): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const request = https.request(
			`${origin}${path}`,
			{ ...doorTls(), method: "POST", headers: { "content-type": "application/json" } },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
			},
		);
		request.on("error", reject);
		request.end(JSON.stringify(body));
	});
}

/** Configures the access thing at `standin` (the control tick) and checks it, answering the fresh state part. */
async function openAt(access: Awaited<ReturnType<typeof accessOf>>, standin: Standin): Promise<NetbirdStatusData> {
	return (await access.netbirdConfigure!({ url: standin.url, token: TOKEN }, context)) as NetbirdStatusData;
}

// --- The tests ----------------------------------------------------------------

it("the door opens on this Pi's NetBird address: Pi Roam's page answers there over https, its routes too, behind a certificate of the plugin's own", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		assert.equal(part.state, "ready");
		assert.deepEqual(part.self, { name: osHostname(), address: "127.0.0.2" });
		assert.equal(part.door.open, true, "the door is open");
		const origin = `https://127.0.0.2:${server.port}`;
		assert.equal(part.door.origin, origin, "the door's origin is the NetBird address and the Pi's own port");
		assert.equal(part.door.error, "");

		// The page answers through the door: Pi Roam's own HTML, on the admitted host.
		const page = await doorFetch(origin, "/", { Connection: "close" });
		assert.equal(page.status, 200, `the door serves Pi Roam's page (got ${page.status})`);
		assert.ok(page.contentType.includes("text/html"), `the page is HTML (${page.contentType})`);
		let visits = (await access.netbirdCheck!({}, context)) as NetbirdStatusData;
		for (let i = 0; i < 50 && !visits.door.visits.some((visit) => visit.event === "close"); i++) {
			await sleep(20);
			visits = (await access.netbirdCheck!({}, context)) as NetbirdStatusData;
		}
		const opened = visits.door.visits.find((visit) => visit.event === "open");
		assert.notEqual(opened, undefined, "the connection log notes a connection opening");
		assert.ok(opened!.peer !== "", "the connection log names the client address");
		assert.ok(
			visits.door.visits.some((visit) => visit.event === "close"),
			"and notes it closing",
		);

		// Another path of the same origin (the PWA manifest, a public route): not refused either.
		const manifest = await doorFetch(origin, "/_remote-roam/manifest.webmanifest");
		assert.equal(manifest.status, 200, `another path travels the door too (got ${manifest.status})`);

		// The local CA is downloadable over Pi Roam's own listener, as a PEM attachment.
		const caRoute = await fetch(`http://127.0.0.1:${server.port}/_remote-roam/netbird-ca.pem`);
		assert.equal(caRoute.status, 200, "the CA certificate route answers");
		assert.ok((caRoute.headers.get("content-type") ?? "").includes("pem"), "the CA is served as a PEM file");
		assert.match(
			caRoute.headers.get("content-disposition") ?? "",
			/attachment; filename="remote-roam-netbird-ca\.pem"/,
		);
		const caBody = await caRoute.text();
		assert.ok(caBody.includes("BEGIN CERTIFICATE"), "the body is a certificate");
		assert.equal(caBody, netbirdDoorCaPem(), "the body is the door's local root CA PEM");
		const caFingerprint = new X509Certificate(caBody).fingerprint256;
		assert.match(caFingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/, "the CA fingerprint is colon-separated hex");
		assert.equal(part.door.caFingerprint, caFingerprint, "the NetBird state carries the CA fingerprint");
		assert.equal(netbirdDoorState().caFingerprint, caFingerprint, "the door state carries the CA fingerprint");

		// The certificates live in the door's own cache corner, their keys private to the server's user.
		const dir = join(CACHE, "netbird-door");
		assert.equal(statSync(dir).mode & 0o777, 0o700, "the door's cache corner is private (0700)");
		const certPath = join(dir, "cert.pem");
		const keyPath = join(dir, "key.pem");
		const caPath = join(dir, "ca.pem");
		const caKeyPath = join(dir, "ca-key.pem");
		assert.ok(existsSync(certPath), "the leaf certificate is kept");
		assert.ok(existsSync(keyPath), "the leaf key is kept");
		assert.equal(statSync(keyPath).mode & 0o777, 0o600, "the leaf key is private (0600)");
		assert.ok(existsSync(caPath), "the local root CA certificate is kept");
		assert.ok(existsSync(caKeyPath), "the CA key is kept");
		assert.equal(statSync(caKeyPath).mode & 0o777, 0o600, "the CA key is private (0600)");
		const caCert = new X509Certificate(readFileSync(caPath));
		assert.equal(caCert.ca, true, "the local root certificate is a CA");
		const leafCert = new X509Certificate(readFileSync(certPath));
		assert.equal(leafCert.verify(caCert.publicKey), true, "the leaf is signed by the local CA");
		assert.ok(
			(leafCert.subjectAltName ?? "").split(", ").includes("IP Address:127.0.0.2"),
			"the leaf's SAN covers the NetBird address",
		);
		assert.equal(netbirdDoorCaPem(), readFileSync(caPath, "utf8"), "netbirdDoorCaPem returns the CA PEM");
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("a Host the door does not admit is refused: the request travels the door, Pi Roam still answers 403", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		assert.equal(part.door.open, true);
		const refused = await doorFetch(part.door.origin, "/", { Host: "evil.example" });
		assert.equal(refused.status, 403, "a foreign Host through the door is refused by Pi Roam");
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("signInLink via netbird: owner-login and recovery at the door's origin, revoked by forgetting the device link (never the setup-key path)", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		const origin = part.door.origin;
		const ownerPrincipal = await owner(server, context);

		// The owner by default: a device link at the door's own address.
		const mine = (await access.signInLink!({ via: "netbird" }, context)) as { url: string; hostname: string };
		assert.ok(mine.url.startsWith(`${origin}/_pi-roam/sign-in/link/#${ownerPrincipal.person}.`));
		assert.equal(mine.hostname, `127.0.0.2:${server.port}`);
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const ownerRow = rows.find((entry) => entry.purpose === "owner-login")!;
		assert.notEqual(ownerRow, undefined);
		assert.equal(ownerRow.channel, "netbird");
		assert.equal(ownerRow.origin, origin);
		assert.equal(ownerRow.person, ownerPrincipal.person);
		assert.equal(ownerRow.state, "live");

		// Another person: bound to them, `recovery` in the ledger, same door and origin.
		const member = await person(server, { name: "Member" }, context);
		const theirs = (await access.signInLink!({ via: "netbird", person: member.person }, context)) as { url: string };
		const token = new URL(theirs.url).hash.slice(1);
		assert.ok(token.startsWith(`${member.person}.`));
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const memberRow = rows.find((entry) => entry.purpose === "recovery" && entry.person === member.person)!;
		assert.equal(memberRow.channel, "netbird");
		assert.equal(memberRow.origin, origin);
		assert.equal(memberRow.state, "live");
		assert.equal(memberRow.netbirdKey, undefined, "a sign-in row carries no setup key");

		// It signs in through the door itself (a POST travels it as the page's GET does).
		const redeem = await doorPost(origin, "/_pi-roam/sign-in/link/", { token });
		assert.equal(redeem.status, 200, "the device link signs the browser in through the door");

		// Revoking the row forgets the device link (not the setup-key path: the stand-in is asked for nothing
		// but the peers list) and the forgotten link no longer signs anyone in.
		const revoked = (await access.revokeLink!({ link: memberRow.link }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked");
		assert.ok(
			standin.requests.every((one) => one.path === "/api/peers"),
			"revoking a sign-in row asks NetBird for nothing (no setup key involved)",
		);
		const gone = await doorPost(origin, "/_pi-roam/sign-in/link/", { token });
		assert.equal(gone.status, 403, "the revoked sign-in link no longer signs anyone in");
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.find((entry) => entry.link === memberRow.link)!.state, "revoked");
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("inviteNewLink via netbird: a Pi invite at the door's origin lasting 7 days, its row on the netbird door", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		const origin = part.door.origin;
		const made = (await access.inviteNewLink!({ via: "netbird", intendedFor: "Guest", role: "viewer" }, context)) as {
			url: string;
			hostname: string;
			svg: string;
		};
		const parsed = new URL(made.url);
		assert.equal(parsed.origin, origin);
		assert.equal(parsed.pathname, "/_pi-roam/invite/");
		assert.equal(made.hostname, `127.0.0.2:${server.port}`);
		assert.ok(made.svg.includes("<svg"));
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const row = rows.find((entry) => entry.purpose === "invite")!;
		assert.notEqual(row, undefined);
		assert.equal(row.channel, "netbird");
		assert.equal(row.origin, origin);
		assert.equal(row.intendedFor, "Guest");
		assert.equal(row.netbirdKey, undefined);
		assert.ok(row.expiresAt !== null && row.expiresAt > Date.now() + 6 * 86_400_000, "the invite lasts 7 days");
		// A Share invite is Pi Roam's own: not revoked here.
		await assert.rejects(access.revokeLink!({ link: row.link as LinkId }, context), /Share/);
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("inviteLink via netbird: a pasted Share invite is rewritten onto the NetBird door and recorded in the ledger", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		const origin = part.door.origin;
		const made = (await access.inviteLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/share123?x=1", intendedFor: "Guest", via: "netbird" },
			context,
		)) as { url: string; hostname: string; svg: string };
		assert.equal(made.url, `${origin}/_pi-roam/invite/share123?x=1`);
		assert.equal(made.hostname, `127.0.0.2:${server.port}`);
		assert.ok(made.svg.includes("<svg"));
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const row = rows.find((entry) => entry.purpose === "invite")!;
		assert.notEqual(row, undefined);
		assert.equal(row.channel, "netbird");
		assert.equal(row.origin, origin);
		assert.equal(row.intendedFor, "Guest");
		// The tailnet rewrite (no via) still records on the tailnet channel.
		await access.inviteLink!({ url: "http://127.0.0.1:3000/_pi-roam/invite/b", intendedFor: "Tail" }, context);
		const after = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const tail = after.find((entry) => entry.intendedFor === "Tail")!;
		assert.notEqual(tail.channel, "netbird");
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("no self peer on the NetBird network: the door stays closed and a netbird link refuses with its plain sentence", async () => {
	const standin = await startStandin([
		{
			id: "peer_ann",
			name: "ann-laptop",
			ip: "100.90.0.1",
			connected: true,
			last_seen: "",
			user_id: "auth0|ann",
			groups: [],
			dns_label: "",
		},
	]);
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		assert.equal(part.state, "ready");
		assert.equal(part.self, null, "this host is no peer of the stand-in network");
		assert.equal(part.door.open, false);
		assert.equal(part.door.origin, "");
		assert.equal(part.door.error, "");
		await assert.rejects(
			access.signInLink!({ via: "netbird" }, context),
			/The NetBird door is not open: the Pi must be a peer on your NetBird network first\./,
		);
		await assert.rejects(
			access.inviteNewLink!({ via: "netbird", intendedFor: "Guest" }, context),
			/NetBird door is not open/,
		);
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

it("an unreachable management server closes the door: the old origin no longer answers", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		const origin = part.door.origin;
		assert.equal(part.door.open, true);
		await stopStandin(standin);
		const checked = (await access.netbirdCheck!({}, context)) as NetbirdStatusData;
		assert.equal(checked.state, "unreachable");
		assert.equal(checked.door.open, false, "the door closed with the network");
		assert.equal(checked.door.origin, "");
		await assert.rejects(doorFetch(origin, "/"), (error: NodeJS.ErrnoException) => {
			assert.equal(error.code, "ECONNREFUSED", "the old origin no longer answers");
			return true;
		});
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
	}
});

it("netbirdClear closes the door: the configuration gone, nothing answers at the old origin", async () => {
	const standin = await startStandin();
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const access = await accessOf(server);
		const part = await openAt(access, standin);
		const origin = part.door.origin;
		assert.equal(part.door.open, true);
		const cleared = (await access.netbirdClear!({}, context)) as NetbirdStatusData;
		assert.equal(cleared.state, "unset");
		assert.equal(cleared.door.open, false, "clearing the configuration closes the door");
		assert.equal(cleared.door.origin, "");
		await assert.rejects(doorFetch(origin, "/"), (error: NodeJS.ErrnoException) => {
			assert.equal(error.code, "ECONNREFUSED", "the old origin no longer answers (the host is not admitted)");
			return true;
		});
	} finally {
		await closeNetbirdDoor();
		clearNetbirdConfig();
		await server.close(context);
		await stopStandin(standin);
	}
});

// --- An orphaned door (a previous module instance's listener) -----------------------------------------------

/** A currently-free port on `address` (bound then released; good enough for a test). */
function freePort(address: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = netCreateServer();
		probe.once("error", reject);
		probe.listen(0, address, () => {
			const got = probe.address();
			const port = typeof got === "object" && got !== null ? got.port : 0;
			probe.close(() => resolve(port));
		});
	});
}

it("a door already listening with our own certificate is adopted, not fought (an orphaned previous instance)", async () => {
	const address = "127.0.0.2";
	const port = await freePort(address);
	// A first open makes the door's certificate (and proves the address binds), then closes: the files stay.
	const first = await openNetbirdDoor({ address, port });
	assert.equal(first.open, true, "the door opens the first time");
	await closeNetbirdDoor();
	// The orphan: an independent TLS server holding our certificate on the same address and port — what a
	// previous module instance's listener looks like to a reloaded plugin.
	const orphan = tlsCreateServer(
		{
			key: readFileSync(join(CACHE, "netbird-door", "key.pem"), "utf8"),
			cert: readFileSync(join(CACHE, "netbird-door", "cert.pem"), "utf8"),
		},
		(socket) => socket.destroy(),
	);
	await new Promise<void>((resolve) => orphan.listen(port, address, () => resolve()));
	try {
		const adopted = await openNetbirdDoor({ address, port });
		assert.equal(adopted.open, true, "adopted as open instead of failing EADDRINUSE");
		assert.equal(adopted.origin, `https://${address}:${port}`);
		assert.equal(adopted.error, "");
		// Re-opening while adopted is the same door (idempotent), and closing clears the state.
		assert.equal((await openNetbirdDoor({ address, port })).open, true);
		await closeNetbirdDoor();
		assert.equal(netbirdDoorState().open, false, "close clears the bound state");
	} finally {
		await closeNetbirdDoor();
		await new Promise<void>((resolve) => orphan.close(() => resolve()));
	}
});

it("the shared listener registry records an opened listener and drops it on close", async () => {
	const address = "127.0.0.2";
	const port = await freePort(address);
	try {
		const opened = await openNetbirdDoor({ address, port });
		assert.equal(opened.open, true, "the door opens");
		const registry = (globalThis as unknown as Record<symbol, unknown>)[
			Symbol.for("remote.roam.netbird-door.listeners")
		];
		assert.ok(registry instanceof Map, "the listener registry is shared on the global object");
		assert.ok(registry.has(`${address}:${port}`), "the listening door is registered");
		await closeNetbirdDoor();
		assert.equal(registry.has(`${address}:${port}`), false, "closing the door removes it from the registry");
	} finally {
		await closeNetbirdDoor();
	}
});

it("orphan adoption: our certificate or an unreachable probe with a known listener adopts; a foreign certificate never does", () => {
	const none = () => false;
	assert.equal(netbirdDoorAdoptable("ours", "EADDRINUSE", false, none), true, "our certificate on the address");
	assert.equal(netbirdDoorAdoptable("ours", "EADDRNOTAVAIL", false, none), false, "only EADDRINUSE can be adopted");
	assert.equal(netbirdDoorAdoptable("unreachable", "EADDRINUSE", true, none), true, "a registered listener");
	assert.equal(
		netbirdDoorAdoptable("unreachable", "EADDRINUSE", false, () => true),
		true,
		"an in-process socket",
	);
	assert.equal(netbirdDoorAdoptable("unreachable", "EADDRINUSE", false, none), false, "an unknown listener");
	assert.equal(
		netbirdDoorAdoptable("foreign", "EADDRINUSE", true, () => true),
		false,
		"a foreign certificate is never adopted",
	);
});

it("a foreign listener on the door's address is not adopted: the door fails EADDRINUSE, plainly", async () => {
	const address = "127.0.0.2";
	const port = await freePort(address);
	const foreignDir = join(DIR, "foreign");
	mkdirSync(foreignDir, { recursive: true });
	const keyPath = join(foreignDir, "key.pem");
	const certPath = join(foreignDir, "cert.pem");
	execFileSync("openssl", [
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
		"/CN=Not The Door",
		"-addext",
		`subjectAltName=IP:${address}`,
	]);
	const foreign = tlsCreateServer(
		{ key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") },
		(socket) => socket.destroy(),
	);
	await new Promise<void>((resolve) => foreign.listen(port, address, () => resolve()));
	try {
		const got = await openNetbirdDoor({ address, port });
		assert.equal(got.open, false, "a foreign listener is never adopted");
		assert.match(got.error, /EADDRINUSE/, "the failure is the plain listen error");
	} finally {
		await closeNetbirdDoor();
		await new Promise<void>((resolve) => foreign.close(() => resolve()));
	}
});

// --- The local root CA ------------------------------------------------------------------------------------

it("the CA route answers 404 before any door certificate has been made", async () => {
	rmSync(join(CACHE, "netbird-door"), { recursive: true, force: true });
	assert.equal(netbirdDoorState().caFingerprint, "", "no CA yet, no fingerprint");
	const server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const response = await fetch(`http://127.0.0.1:${server.port}/_remote-roam/netbird-ca.pem`);
		assert.equal(response.status, 404, "no CA yet, no certificate to download");
		assert.match(await response.text(), /No NetBird door certificate has been made yet\./);
		assert.equal(netbirdDoorState().caFingerprint, "", "still no fingerprint before the door opens");
	} finally {
		rmSync(join(CACHE, "netbird-door"), { recursive: true, force: true });
		await server.close(context);
	}
});

it("the local root CA is reused when the address changes; only the leaf is reissued", async () => {
	// Start from an empty door cache so the CA is made by this test.
	rmSync(join(CACHE, "netbird-door"), { recursive: true, force: true });
	assert.equal(netbirdDoorCaPem(), undefined, "no CA before the door first opens");
	const dir = join(CACHE, "netbird-door");
	const firstAddress = "127.0.0.2";
	const firstPort = await freePort(firstAddress);
	try {
		const first = await openNetbirdDoor({ address: firstAddress, port: firstPort });
		assert.equal(first.open, true, "the door opens on the first address");
		await closeNetbirdDoor();
		const ca = readFileSync(join(dir, "ca.pem"), "utf8");
		const caCert = new X509Certificate(ca);
		assert.equal(netbirdDoorCaPem(), ca, "netbirdDoorCaPem returns the CA PEM");
		assert.equal(netbirdDoorState().open, false, "the door is closed after close");
		assert.equal(
			netbirdDoorState().caFingerprint,
			caCert.fingerprint256,
			"the CA fingerprint is still reported while the door is closed",
		);

		const secondAddress = "127.0.0.3";
		const secondPort = await freePort(secondAddress);
		const second = await openNetbirdDoor({ address: secondAddress, port: secondPort });
		assert.equal(second.open, true, "the door opens on the second address");
		await closeNetbirdDoor();
		assert.equal(readFileSync(join(dir, "ca.pem"), "utf8"), ca, "the CA is reused across addresses");
		const leaf = new X509Certificate(readFileSync(join(dir, "cert.pem")));
		assert.equal(leaf.verify(caCert.publicKey), true, "the new leaf is signed by the same CA");
		assert.ok(
			(leaf.subjectAltName ?? "").split(", ").includes(`IP Address:${secondAddress}`),
			"the new leaf's SAN covers the new address",
		);
	} finally {
		await closeNetbirdDoor();
	}
});

it("a corrupted cert.pem or an old self-signed leaf is replaced with a valid CA-signed leaf", async () => {
	const dir = join(CACHE, "netbird-door");
	const address = "127.0.0.2";
	const port = await freePort(address);
	const first = await openNetbirdDoor({ address, port });
	assert.equal(first.open, true, "the door opens");
	await closeNetbirdDoor();
	const ca = readFileSync(join(dir, "ca.pem"), "utf8");
	const caCert = new X509Certificate(ca);

	// A corrupted certificate file with the meta still naming this address.
	writeFileSync(join(dir, "cert.pem"), "not a certificate\n");
	try {
		const repaired = await openNetbirdDoor({ address, port });
		assert.equal(repaired.open, true, "the door opens with a remade leaf");
		await closeNetbirdDoor();
		const leaf = new X509Certificate(readFileSync(join(dir, "cert.pem")));
		assert.equal(leaf.verify(caCert.publicKey), true, "a CA-signed leaf replaced the corrupted one");
		assert.equal(readFileSync(join(dir, "ca.pem"), "utf8"), ca, "the CA stayed the same");

		// An old version's self-signed leaf for the same address.
		const oldDir = join(DIR, "old-self-signed");
		mkdirSync(oldDir, { recursive: true });
		const oldKeyPath = join(oldDir, "key.pem");
		const oldCertPath = join(oldDir, "cert.pem");
		execFileSync("openssl", [
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			oldKeyPath,
			"-out",
			oldCertPath,
			"-days",
			"3650",
			"-subj",
			"/CN=Pi Roam NetBird",
			"-addext",
			`subjectAltName=IP:${address}`,
		]);
		const oldLeafPem = readFileSync(oldCertPath, "utf8");
		writeFileSync(join(dir, "key.pem"), readFileSync(oldKeyPath, "utf8"));
		writeFileSync(join(dir, "cert.pem"), oldLeafPem);
		const reissued = await openNetbirdDoor({ address, port });
		assert.equal(reissued.open, true, "the door opens with a reissued leaf");
		await closeNetbirdDoor();
		const newLeaf = new X509Certificate(readFileSync(join(dir, "cert.pem")));
		assert.equal(newLeaf.verify(caCert.publicKey), true, "the old self-signed leaf was replaced by a CA-signed one");
		assert.notEqual(
			newLeaf.fingerprint256,
			new X509Certificate(oldLeafPem).fingerprint256,
			"the leaf is a fresh certificate",
		);
		assert.equal(readFileSync(join(dir, "ca.pem"), "utf8"), ca, "the CA stayed the same");
	} finally {
		await closeNetbirdDoor();
	}
});

it("a corrupt CA key is remade together with the leaf", async () => {
	const dir = join(CACHE, "netbird-door");
	const address = "127.0.0.2";
	const port = await freePort(address);
	const first = await openNetbirdDoor({ address, port });
	assert.equal(first.open, true, "the door opens");
	await closeNetbirdDoor();
	const caBefore = readFileSync(join(dir, "ca.pem"), "utf8");

	writeFileSync(join(dir, "ca-key.pem"), "not a key\n");
	try {
		const opened = await openNetbirdDoor({ address, port });
		assert.equal(opened.open, true, "the door opens with a remade CA");
		await closeNetbirdDoor();
		const caAfter = netbirdDoorCaPem();
		assert.notEqual(caAfter, undefined, "a CA exists after the door opens");
		assert.notEqual(caAfter, caBefore, "the unusable CA was remade");
		assert.equal(statSync(join(dir, "ca-key.pem")).mode & 0o777, 0o600, "the remade CA key is private (0600)");
		const leaf = new X509Certificate(readFileSync(join(dir, "cert.pem")));
		assert.equal(leaf.verify(new X509Certificate(caAfter!).publicKey), true, "the leaf is signed by the remade CA");
	} finally {
		await closeNetbirdDoor();
	}
});
