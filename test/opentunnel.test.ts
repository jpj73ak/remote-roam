// The OpenTunnel door: a public HTTPS address through opentunnel.xyz's blind relay, driven by the `opentunnel` CLI
// in the plugin's own XDG dirs. On a whole test server (a real port) with a stand-in `opentunnel` (`$OPENTUNNEL_BIN`
// and `$TAILSCALE_ROAM_CACHE`): starting opens a random door address, records a `door` row in the ledger (origin =
// the tunnel host only, never the route), serves the route at this Pi's port; a link gets its own route and ledger
// row and can be revoked on its own; rotating and stopping revoke the old addresses; and its time closes it.

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer } from "@earendil-works/pi-roam/v1/testing";
import {
	ACCESS_KIND,
	AccessKind,
	type LedgerEntryData,
	type LinkId,
	SignInRecovery,
	type StatusData,
	type TunnelStateData,
	type WhoRowData,
} from "../contract.ts";
import { checkTunnelPresence } from "../tunnel-door.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE_ID = "fakeid123456";
const FAKE_HOST = `${FAKE_ID}.opentunnel.xyz`;

// A stand-in `opentunnel` CLI: `up` writes the tunnel identity and runs a tiny daemon on the control socket (which
// answers status/reload/stop and serves the routes file's names); `down` stops it. The plugin's own dirs (XDG under
// $TAILSCALE_ROAM_CACHE) stay in a temp directory, so the real cache and the real binary are never touched.
const DIR = mkdtempSync(join(tmpdir(), "opentunnel-fake-"));
const CACHE = join(DIR, "cache");
const FAKE_JS = join(DIR, "fake-opentunnel.mjs");
const FAKE_CLI = join(DIR, "opentunnel");
writeFileSync(
	FAKE_JS,
	[
		'import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
		'import { connect, createServer } from "node:net";',
		'import { dirname, join } from "node:path";',
		"const args = process.argv.slice(2);",
		"const profile = args[args.includes('--profile') ? args.indexOf('--profile') + 1 : 2];",
		"const command = args[args.indexOf('--profile') + 2];",
		"const ID = 'fakeid123456';",
		"const HOST = ID + '.opentunnel.xyz';",
		"const paths = {",
		"  identity: join(process.env.XDG_DATA_HOME, 'opentunnel', profile, 'tunnel.json'),",
		"  socket: join(process.env.XDG_RUNTIME_DIR, 'opentunnel', profile + '.sock'),",
		"  config: join(process.env.XDG_CONFIG_HOME, 'opentunnel', profile + '.toml'),",
		"  log: join(process.env.XDG_STATE_HOME, 'opentunnel', profile, 'daemon.log'),",
		"};",
		"function routes() {",
		"  const out = {};",
		"  let text = '';",
		"  try { text = readFileSync(paths.config, 'utf8'); } catch { return out; }",
		"  for (const line of text.split('\\n')) {",
		'    const found = /^([a-z0-9@-]+) = "(.+)"$/.exec(line.trim());',
		"    if (found !== null && found[1] !== 'routes') out[found[1]] = found[2];",
		"  }",
		"  return out;",
		"}",
		"function request(command, timeoutMs = 2000) {",
		"  return new Promise((resolve) => {",
		"    let done = false;",
		"    const finish = (value) => { if (!done) { done = true; resolve(value); } };",
		"    const socket = connect(paths.socket);",
		"    const timer = setTimeout(() => { socket.destroy(); finish(undefined); }, timeoutMs);",
		"    let text = '';",
		"    socket.on('connect', () => socket.write(JSON.stringify({ command }) + '\\n'));",
		"    socket.on('data', (chunk) => { text += String(chunk); });",
		"    socket.on('end', () => { clearTimeout(timer); try { finish(JSON.parse(text)); } catch { finish(undefined); } });",
		"    socket.on('error', () => { clearTimeout(timer); finish(undefined); });",
		"  });",
		"}",
		"async function status() { const answer = await request('status'); return answer?.ok === true ? answer.status : undefined; }",
		"async function waitFor(want, ms = 4000) {",
		"  const until = Date.now() + ms;",
		"  while (Date.now() < until) {",
		"    const now = (await status()) !== undefined;",
		"    if (now === want) return true;",
		"    await new Promise((resolve) => setTimeout(resolve, 40));",
		"  }",
		"  return false;",
		"}",
		"if (command === '--daemon-helper') {",
		"  mkdirSync(dirname(paths.socket), { recursive: true, mode: 0o700 });",
		"  mkdirSync(dirname(paths.log), { recursive: true, mode: 0o700 });",
		"  rmSync(paths.socket, { force: true });",
		"  const server = createServer((socket) => {",
		"    let text = '';",
		"    socket.on('data', (chunk) => {",
		"      text += String(chunk);",
		"      if (!text.includes('\\n')) return;",
		"      let message = {};",
		"      try { message = JSON.parse(text.trim()); } catch {}",
		"      const answer = { ok: true, status: { pid: process.pid, version: '0.7.0-fake', profile, phase: 'running', tunnel: { state: 'connected', hostname: HOST, routes: routes(), session: 'sess_fake', connections: 0, connected_at: Date.now(), last_error: null }, last_error: null, started_at: Date.now() } };",
		"      socket.end(JSON.stringify(answer));",
		"      if (message.command === 'stop') {",
		"        server.close(() => { rmSync(paths.socket, { force: true }); process.exit(0); });",
		"        setTimeout(() => { rmSync(paths.socket, { force: true }); process.exit(0); }, 100);",
		"      }",
		"    });",
		"  });",
		"  server.listen(paths.socket);",
		"  appendFileSync(paths.log, new Date().toISOString() + '  INFO opentunnel::daemon: service started profile=' + profile + ' pid=' + process.pid + '\\n');",
		"} else if (command === 'up') {",
		"  if (existsSync(join(process.env.XDG_CONFIG_HOME, '..', 'fail'))) { process.stderr.write('opentunnel: cannot reach opentunnel.xyz\\n'); process.exit(2); }",
		"  mkdirSync(dirname(paths.identity), { recursive: true, mode: 0o700 });",
		"  if (!existsSync(paths.identity)) writeFileSync(paths.identity, JSON.stringify({ id: ID, hostname: HOST, certificateExpiry: new Date(Date.now() + 90 * 86400000).toISOString() }), { mode: 0o600 });",
		"  if ((await status()) === undefined) {",
		"    const { spawn } = await import('node:child_process');",
		"    mkdirSync(dirname(paths.log), { recursive: true, mode: 0o700 });",
		"    const errFile = join(dirname(paths.log), 'daemon-err.txt');",
		"    const fd = openSync(errFile, 'a');",
		"    spawn(process.execPath, [process.argv[1], '--profile', profile, '--daemon-helper'], { detached: true, stdio: ['ignore', fd, fd], env: process.env }).unref();",
		"    closeSync(fd);",
		"    if (!(await waitFor(true))) {",
		"      let said = '';",
		"      try { said = readFileSync(errFile, 'utf8'); } catch {}",
		"      process.stderr.write('the fake daemon did not start: ' + said + '\\n');",
		"      process.exit(3);",
		"    }",
		"  } else { await request('reload'); }",
		"  process.stdout.write('Connected https://' + HOST + '\\n');",
		"} else if (command === 'down') {",
		"  const had = (await status()) !== undefined;",
		"  if (had) { await request('stop'); await waitFor(false); }",
		"  process.stdout.write(had ? 'Disconnected profile ' + profile + '.\\n' : 'Profile ' + profile + ' is not connected.\\n');",
		"} else {",
		"  process.stdout.write('opentunnel 0.7.0-fake\\n');",
		"}",
		"",
	].join("\n"),
	{ mode: 0o644 },
);
writeFileSync(FAKE_CLI, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_JS)} "$@"\n`, {
	mode: 0o755,
});

const previousBin = process.env.OPENTUNNEL_BIN;
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.OPENTUNNEL_BIN = FAKE_CLI;
process.env.REMOTE_ROAM_CACHE = CACHE;
delete process.env.TAILSCALE_ROAM_CACHE;

const socketFile = () => join(CACHE, "opentunnel", "run", "opentunnel", "pi.sock");
const routesFile = () => join(CACHE, "opentunnel", "config", "opentunnel", "pi.toml");
const logFile = () => join(CACHE, "opentunnel", "state", "opentunnel", "pi", "daemon.log");

/** Ends a stand-in daemon left by a test (a best-effort stop over its socket). */
async function stopFakeDaemon(): Promise<void> {
	if (!existsSync(socketFile())) return;
	await new Promise<void>((resolve) => {
		const socket = connect(socketFile());
		socket.on("connect", () => socket.write(`${JSON.stringify({ command: "stop" })}\n`));
		socket.on("error", () => resolve());
		socket.on("close", () => resolve());
		socket.resume();
		setTimeout(() => {
			socket.destroy();
			resolve();
		}, 500);
	});
	for (let i = 0; i < 30 && existsSync(socketFile()); i++) await sleep(50);
}

after(async () => {
	await stopFakeDaemon();
	if (previousBin === undefined) delete process.env.OPENTUNNEL_BIN;
	else process.env.OPENTUNNEL_BIN = previousBin;
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(DIR, { recursive: true, force: true });
});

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

const routeOf = (url: string) => new URL(url).hostname.split(".")[0];

it("opens the door on a random address with its QR and a ledger `door` row; the route serves this Pi's port; prints visits", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const before = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(before.on, false);
		assert.equal(before.phase, "off");
		assert.equal(before.installed, true, "the stand-in binary is found through $OPENTUNNEL_BIN");
		assert.equal(before.url, "");
		assert.equal(before.error, null);

		const started = (await access.tunnelStart!(
			{ duration: "30m", intendedFor: "Real Name (Member)" },
			context,
		)) as TunnelStateData;
		assert.equal(started.on, true);
		assert.equal(started.phase, "on");
		assert.equal(started.hostname, FAKE_HOST);
		assert.match(started.url, /^https:\/\/[0-9a-f]{16}\.fakeid123456\.opentunnel\.xyz$/);
		const route = routeOf(started.url);
		assert.ok(started.svg.includes("<svg"), "the door address comes as a QR code");
		assert.ok(started.qr !== "");
		assert.ok(started.expiresAt !== null && started.expiresAt > Date.now());
		assert.equal(started.error, null);
		assert.deepEqual(started.links, []);

		// The routes file the daemon serves: the door's route at this Pi's own port.
		assert.ok(readFileSync(routesFile(), "utf8").includes(`${route} = "127.0.0.1:${server.port}"`));
		// The ledger: a `door` row for Real Name (Member), origin = the tunnel's own host, never the random route.
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		assert.equal(entries[0].purpose, "door");
		assert.equal(entries[0].channel, "opentunnel");
		assert.equal(entries[0].intendedFor, "Real Name (Member)");
		assert.equal(entries[0].origin, `https://${FAKE_HOST}`);
		assert.equal(entries[0].state, "live");
		assert.equal(entries[0].expiresAt, started.expiresAt);
		assert.ok(
			!JSON.stringify(entries[0]).includes(route),
			"the random route is a secret and is never kept in the ledger",
		);

		// A second start while open is refused (stop or rotate instead).
		await assert.rejects(access.tunnelStart!({ duration: "30m" }, context), /already open/);

		// Visits: an access-log line of the daemon resolves to the door.
		appendFileSync(
			logFile(),
			`${new Date().toISOString()}  INFO opentunnel::daemon: event={"type":"connection-opened","conn":7,"route":"${route}","peer":"[2001:db8::1]:51234"}\n`,
		);
		const visited = (await access.tunnel!({}, context)) as TunnelStateData;
		const last = visited.visits[visited.visits.length - 1];
		assert.equal(last.door, true);
		assert.equal(last.label, "");
		assert.equal(last.event, "open");
		assert.equal(last.peer, "[2001:db8::1]:51234");

		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("a link on its own OpenTunnel route: rewritten onto it, recorded as invite (origin = the tunnel host), shown with its name, revocable alone", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!({ duration: "30m" }, context)) as TunnelStateData;
		const doorRoute = routeOf(started.url);

		const made = (await access.tunnelLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/abc?x=1#frag", intendedFor: "Real Name (Member)" },
			context,
		)) as { url: string; hostname: string; qr: string; svg: string };
		const path = new URL(made.url);
		const route = routeOf(made.url);
		assert.match(route, /^[0-9a-f]{16}$/);
		assert.notEqual(route, doorRoute, "a link gets a route of its own");
		assert.equal(path.hostname, `${route}.${FAKE_HOST}`);
		assert.equal(made.hostname, `${route}.${FAKE_HOST}`, "the hostname answers the host the link opens at");
		assert.equal(
			`${path.pathname}${path.search}${path.hash}`,
			"/_pi-roam/invite/abc?x=1#frag",
			"the link's path is kept",
		);
		assert.ok(made.svg.includes("<svg"));
		// Both routes are served at this Pi's port.
		const toml = readFileSync(routesFile(), "utf8");
		assert.ok(toml.includes(`${doorRoute} = "127.0.0.1:${server.port}"`));
		assert.ok(toml.includes(`${route} = "127.0.0.1:${server.port}"`));

		// The ledger entry: invite on OpenTunnel, bound to the door's expiry, origin the tunnel host (no route).
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const invite = entries.find((entry) => entry.purpose === "invite");
		assert.notEqual(invite, undefined);
		assert.equal(invite!.channel, "opentunnel");
		assert.equal(invite!.intendedFor, "Real Name (Member)");
		assert.equal(invite!.origin, `https://${FAKE_HOST}`);
		assert.equal(invite!.expiresAt, started.expiresAt);
		assert.equal(invite!.state, "live");
		assert.ok(!JSON.stringify(invite).includes(route), "the link's route is never kept in the ledger");

		// The door's state lists the link with its own address and name; a visit on its route carries that name.
		let state = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(state.links.length, 1);
		assert.equal(state.links[0].link, invite!.link);
		assert.equal(state.links[0].intendedFor, "Real Name (Member)");
		assert.equal(state.links[0].purpose, "invite");
		assert.equal(state.links[0].url, made.url);
		assert.equal(state.links[0].expiresAt, started.expiresAt);
		appendFileSync(
			logFile(),
			`${new Date().toISOString()}  INFO opentunnel::daemon: event={"type":"connection-opened","conn":9,"route":"${route}","peer":"198.51.100.7:40000"}\n`,
		);
		state = (await access.tunnel!({}, context)) as TunnelStateData;
		const visit = state.visits[state.visits.length - 1];
		assert.equal(visit.door, false);
		assert.equal(visit.label, "Real Name (Member)", "the visit is named by the link's owner-given name");
		assert.equal(visit.peer, "198.51.100.7:40000");
		const visitedRows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const visitedRow = visitedRows.find((entry) => entry.link === invite!.link)!;
		assert.equal(visitedRow.uses, 1, "the link's ledger row counts the visit");
		assert.ok(visitedRow.lastUsedAt !== null, "and keeps when it was last used");

		// Revoking the link: its route leaves the routes file (the door's stays), the ledger row reads `revoked`.
		const after = (await access.tunnelRevoke!({ link: invite!.link }, context)) as TunnelStateData;
		assert.deepEqual(after.links, []);
		const remaining = readFileSync(routesFile(), "utf8");
		assert.ok(remaining.includes(`${doorRoute} = "127.0.0.1:${server.port}"`));
		assert.ok(!remaining.includes(`${route} =`), "the revoked route is no longer served");
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.find((entry) => entry.link === invite!.link)!.state, "revoked");

		// The door's own row cannot be revoked this way; an unknown link is refused.
		const doorRow = rows.find((entry) => entry.purpose === "door")!;
		await assert.rejects(access.tunnelRevoke!({ link: doorRow.link }, context), /door's own address/);
		await assert.rejects(access.tunnelRevoke!({ link: "no-such-link" as LinkId }, context), /no OpenTunnel address/);

		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("extending the door moves its closing time out: the door and its live link rows follow, the address keeps, and a closed door is refused", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!(
			{ duration: "30m", intendedFor: "Guest" },
			context,
		)) as TunnelStateData;
		assert.ok(started.expiresAt !== null);
		const made = (await access.tunnelLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/one", intendedFor: "Guest" },
			context,
		)) as { url: string };
		const before = made.url;

		const extended = (await access.tunnelExtend!({ duration: "2h" }, context)) as TunnelStateData;
		assert.ok(extended.expiresAt !== null && extended.expiresAt > started.expiresAt! + 3_600_000);
		assert.equal(extended.url, started.url, "the address keeps");
		assert.equal(extended.links[0]?.url, before, "its links keep their addresses");
		assert.equal(extended.error, null);

		// The ledger follows the new closing time: the door row and the live link row.
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.ok(rows.every((row) => row.expiresAt !== null && row.expiresAt === extended.expiresAt));
		assert.ok(rows.every((row) => row.state === "live"));

		await access.tunnelStop!({}, context);
		await assert.rejects(access.tunnelExtend!({ duration: "30m" }, context), /not open/);

		// Three months is the ceiling, and a long door's timer does not overflow Node's 24.8-day timer limit.
		const long = (await access.tunnelStart!({ duration: "90d" }, context)) as TunnelStateData;
		assert.ok(long.expiresAt !== null && long.expiresAt > Date.now() + 89 * 86_400_000);
		await sleep(150);
		const still = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(still.on, true, "a 90-day door stays open");
		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("rotating the door puts it on a fresh route, revoking the old one (its ledger row `revoked`), keeping the closing time and the name", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!({ duration: "8h", intendedFor: "Guest" }, context)) as TunnelStateData;
		const firstRoute = routeOf(started.url);

		const rotated = (await access.tunnelRotate!({}, context)) as TunnelStateData;
		assert.equal(rotated.on, true);
		assert.notEqual(rotated.url, started.url, "a fresh random route");
		assert.notEqual(routeOf(rotated.url), firstRoute);
		assert.equal(rotated.expiresAt, started.expiresAt, "the closing time stays");
		assert.ok(rotated.svg.includes("<svg"));
		const toml = readFileSync(routesFile(), "utf8");
		assert.ok(toml.includes(`${routeOf(rotated.url)} = "127.0.0.1:${server.port}"`));
		assert.ok(!toml.includes(`${firstRoute} =`), "the old route is gone");

		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const doors = rows.filter((entry) => entry.purpose === "door");
		assert.equal(doors.length, 2);
		assert.equal(doors[0].state, "live", "the newer door row is live");
		assert.equal(doors[0].intendedFor, "Guest", "the name carries over to the new address");
		assert.equal(doors[1].state, "revoked", "the old door row is revoked");
		assert.equal(doors[0].origin, `https://${FAKE_HOST}`);

		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("stopping the door closes it now: the service stops, the routes go, and its ledger rows read `revoked`", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await access.tunnelStart!({ duration: "30m", intendedFor: "Guest" }, context);
		await access.tunnelLink!({ url: "http://127.0.0.1:3000/_pi-roam/invite/one", intendedFor: "Guest" }, context);
		assert.ok(existsSync(socketFile()), "the stand-in daemon is running");

		const stopped = (await access.tunnelStop!({}, context)) as TunnelStateData;
		assert.equal(stopped.on, false);
		assert.equal(stopped.phase, "off");
		assert.equal(stopped.url, "");
		assert.equal(stopped.qr, "");
		assert.deepEqual(stopped.links, []);
		assert.equal(stopped.expiresAt, null);
		assert.equal(existsSync(socketFile()), false, "the daemon stopped");
		assert.equal(readFileSync(routesFile(), "utf8").trim(), "[routes]", "no route is left");

		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 2);
		assert.ok(
			rows.every((entry) => entry.state === "revoked"),
			"the door and its link are revoked in the ledger",
		);
	} finally {
		await server.close(context);
	}
});

it("a door started without a name reads 'Anyone with the door link' (not Unnamed), and history rows can be removed while a live row is refused", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await access.tunnelStart!({ duration: "30m" }, context);
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0].purpose, "door");
		assert.equal(rows[0].intendedFor, "Anyone with the door link", "a door with no name is named by default");
		assert.equal(rows[0].state, "live");
		await assert.rejects(access.removeLink!({ link: rows[0].link }, context), /still live/, "a live row stays");
		await access.tunnelStop!({}, context);
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows[0].state, "revoked");
		const link: LinkId = rows[0].link;
		assert.equal(await access.removeLink!({ link }, context), null);
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 0, "the revoked row is gone from the ledger");
		await assert.rejects(access.removeLink!({ link }, context), /not in the ledger/);
	} finally {
		await server.close(context);
	}
});

it("the door closes of itself at its time (the dead-man's switch): the service stops and its rows are expired, not revoked", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!({ duration: "2s", intendedFor: "Guest" }, context)) as TunnelStateData;
		assert.equal(started.on, true);
		await sleep(2600);
		const after = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(after.on, false, "past its time the door closed itself");
		assert.equal(after.phase, "off");
		assert.equal(after.url, "");
		assert.equal(existsSync(socketFile()), false, "the daemon stopped");
		assert.equal(readFileSync(routesFile(), "utf8").trim(), "[routes]", "no route is left");
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0].state, "expired", "a row whose own closing time passed reads expired");
	} finally {
		await server.close(context);
	}
});

it("the periodic presence check closes the door when the detached daemon is gone", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!(
			{ duration: "30m", intendedFor: "Presence" },
			context,
		)) as TunnelStateData;
		const invite = (await access.tunnelLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/presence", intendedFor: "Guest" },
			context,
		)) as { url: string };
		assert.ok(started.url !== "" && invite.url !== "");
		assert.ok(existsSync(socketFile()), "the stand-in daemon is running");

		// The daemon disappears behind the door's back: the stored session still says the door is open.
		await stopFakeDaemon();
		assert.equal(existsSync(socketFile()), false);

		assert.equal(await checkTunnelPresence(), true, "the presence check sees the missing daemon and closes the door");
		const after = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(after.on, false, "the door reads closed");
		assert.equal(after.phase, "off");
		assert.equal(after.url, "");
		assert.equal(readFileSync(routesFile(), "utf8").trim(), "[routes]", "no route is left");
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 2);
		assert.ok(
			rows.every((entry) => entry.state === "revoked"),
			"the door and its link are revoked in the ledger",
		);
		assert.equal(await checkTunnelPresence(), false, "a closed door is not touched again");
		const runtime = (globalThis as unknown as Record<symbol, Record<string, unknown> | undefined>)[
			Symbol.for("remote.roam.open-tunnel-door")
		];
		assert.equal(runtime?.armedUntil, 0, "the armed time is cleared");
		assert.equal(runtime?.timer, undefined, "the expiry timer is cleared");
		assert.equal(runtime?.guard, undefined, "the minute guard is cleared");
		assert.equal(runtime?.presenceTimer, undefined, "the presence check is cleared");
	} finally {
		await server.close(context);
	}
});

it("a reloaded door module adopts the shared runtime and repairs missing fields", async () => {
	const key = Symbol.for("remote.roam.open-tunnel-door");
	const raw = (globalThis as unknown as Record<symbol, Record<string, unknown> | undefined>)[key];
	assert.ok(raw !== undefined, "the door runtime is shared through the global object");
	const saved = {
		armedUntil: raw!.armedUntil,
		flight: raw!.flight,
		lastTally: raw!.lastTally,
	};
	try {
		raw!.armedUntil = Number.NaN;
		raw!.flight = undefined;
		raw!.lastTally = { startedAt: "broken", tallies: null };
		const fresh = await import(new URL("../tunnel-door.ts?reload=1", import.meta.url).href);
		assert.equal(raw!.armedUntil, 0, "an unusable armed time is repaired");
		assert.equal(typeof (raw!.flight as Promise<unknown>).then, "function", "the lock chain is repaired");
		assert.equal(raw!.lastTally, undefined, "an unusable tally is forgotten");
		assert.equal(
			await fresh.withTunnelLock(async () => true),
			true,
			"the fresh module operates on the same shared runtime and lock chain",
		);
	} finally {
		raw!.armedUntil = saved.armedUntil;
		raw!.flight = saved.flight;
		raw!.lastTally = saved.lastTally;
	}
});

it("a failed start leaves the door closed, says why, and records the problem", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const failFile = join(CACHE, "opentunnel", "fail");
		mkdirSync(join(CACHE, "opentunnel"), { recursive: true, mode: 0o700 });
		writeFileSync(failFile, "1");
		await assert.rejects(access.tunnelStart!({ duration: "30m" }, context), /cannot reach opentunnel\.xyz/);
		rmSync(failFile, { force: true });
		const state = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(state.on, false);
		assert.equal(state.phase, "off");
		assert.match(state.error ?? "", /cannot reach opentunnel\.xyz/);
		assert.equal(readFileSync(routesFile(), "utf8").trim(), "[routes]", "no route is left after a failed start");
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.length, 0, "a failed start records no door row");
	} finally {
		await server.close(context);
	}
});

it("a sign-in link at the door for the owner (or a person) redeems as them, and the ledger keeps the opentunnel door with the tunnel host only", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await assert.rejects(access.tunnelSignIn!({}, context), /off/);
		const started = (await access.tunnelStart!({ duration: "30m" }, context)) as TunnelStateData;
		const doorRoute = routeOf(started.url);
		const ownerPrincipal = await owner(server, context);

		// The owner by default: a device link at the door's own address.
		const mine = (await access.tunnelSignIn!({}, context)) as {
			url: string;
			hostname: string;
			qr: string;
			svg: string;
		};
		const parsed = new URL(mine.url);
		const token = parsed.hash.slice(1);
		assert.equal(parsed.protocol, "https:");
		assert.equal(
			parsed.hostname,
			`${doorRoute}.${FAKE_HOST}`,
			"the link opens at the door's own address (same origin as the door)",
		);
		assert.equal(parsed.pathname, "/_pi-roam/sign-in/link/");
		assert.ok(token.startsWith(`${ownerPrincipal.person}.`), "the device link bears the owner's person");
		assert.equal(mine.hostname, `${doorRoute}.${FAKE_HOST}`);
		assert.ok(mine.svg.includes("<svg"));
		// The ledger: owner-login on the opentunnel door, origin the tunnel's host only (never the door's route).
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const ownerRow = rows.find((entry) => entry.purpose === "owner-login")!;
		assert.equal(ownerRow.person, ownerPrincipal.person);
		assert.equal(ownerRow.channel, "opentunnel");
		assert.equal(ownerRow.origin, `https://${FAKE_HOST}`);
		assert.equal(ownerRow.state, "live");
		assert.ok(ownerRow.expiresAt !== null && ownerRow.expiresAt > Date.now());
		assert.ok(!JSON.stringify(ownerRow).includes(doorRoute), "the door's route is never kept in the ledger");

		// It redeems through Pi Roam's own sign-in route: a session for the owner.
		const redeem = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/link/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token }),
		});
		assert.equal(redeem.status, 200);
		const answer = (await redeem.json()) as { token?: string; open?: string };
		assert.equal(typeof answer.token, "string", "redeeming signs the browser in");

		// Another person: bound to them, `recovery` in the ledger, same door and origin.
		const member = await person(server, { name: "Member" }, context);
		const theirs = (await access.tunnelSignIn!({ person: member.person }, context)) as { url: string };
		assert.ok(new URL(theirs.url).hash.slice(1).startsWith(`${member.person}.`));
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const memberRow = rows.find((entry) => entry.purpose === "recovery" && entry.person === member.person)!;
		assert.equal(memberRow.intendedFor, "Member");
		assert.equal(memberRow.channel, "opentunnel");
		assert.equal(memberRow.origin, `https://${FAKE_HOST}`);

		// The recovery remote, asked for an origin at the door, also records the opentunnel door and the host only.
		const ownerClient = await server.client(ownerPrincipal, context);
		const recovery = await ownerClient.get(SignInRecovery, {}, context);
		const atDoor = (await recovery.makeLink(
			{ person: member.person, origin: new URL(started.url).origin },
			context,
		)) as {
			url: string;
		};
		assert.ok(atDoor.url.startsWith(`${new URL(started.url).origin}/_pi-roam/sign-in/link/#`));
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const newest = rows.find((entry) => entry.purpose === "recovery" && entry.person === member.person)!;
		assert.equal(newest.channel, "opentunnel");
		assert.equal(newest.origin, `https://${FAKE_HOST}`);
		recovery.release();

		await access.tunnelStop!({}, context);
		await assert.rejects(access.tunnelSignIn!({}, context), /off/);
	} finally {
		await server.close(context);
	}
});

it("a sign-in link with its own duration: our own one-use provider, capped by the door, expiring on time, and revoked", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.tunnelStart!({ duration: "8h" }, context)) as TunnelStateData;
		const ownerPrincipal = await owner(server, context);
		const mine = (await access.tunnelSignIn!({ duration: "2h" }, context)) as {
			url: string;
			hostname: string;
			svg: string;
		};
		const parsed = new URL(mine.url);
		assert.equal(parsed.pathname, "/_pi-roam/sign-in/remote.roam.link/");
		const token = parsed.hash.slice(1);
		assert.ok(token.startsWith(`${ownerPrincipal.person}.`), "the token names its person");
		assert.equal(mine.hostname, `${routeOf(started.url)}.${FAKE_HOST}`);
		assert.ok(mine.svg.includes("<svg"));
		const now = Date.now();
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const ownerRow = rows.find((entry) => entry.purpose === "owner-login")!;
		assert.equal(ownerRow.channel, "opentunnel");
		assert.equal(ownerRow.origin, `https://${FAKE_HOST}`);
		assert.ok(
			ownerRow.expiresAt !== null &&
				ownerRow.expiresAt > now + 60 * 60_000 &&
				ownerRow.expiresAt <= now + 2 * 60 * 60_000 + 5_000,
			"the link lasts the 2 hours asked for",
		);
		assert.ok(ownerRow.expiresAt < started.expiresAt!, "the 2 hours end before the 8-hour door closes");

		// The provider's page and stylesheet are served by Pi Roam's sign-in plugin at our provider's prefix.
		const page = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/remote.roam.link/`);
		assert.equal(page.status, 200);
		assert.ok((await page.text()).includes("localStorage"));
		const css = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/remote.roam.link/link.css`);
		assert.equal(css.status, 200);

		// It redeems once through our provider: a sign-in token for Pi, then no more.
		const post = (value: string) =>
			fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/remote.roam.link/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: value }),
			});
		const redeemed = await post(token);
		assert.equal(redeemed.status, 200);
		const answer = (await redeemed.json()) as { token?: string; open?: string };
		assert.equal(typeof answer.token, "string", "redeeming signs the browser in");
		assert.equal(answer.open, "/");
		assert.equal((await post(token)).status, 403, "the link is one use");
		const usedRows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const usedOwnerRow = usedRows.find((entry) => entry.link === ownerRow.link)!;
		assert.equal(usedOwnerRow.uses, 1, "the sign-in link's ledger row notes the sign-in");
		assert.ok(usedOwnerRow.lastUsedAt !== null);

		// 8 hours asked at an 8-hour door: capped to the door's closing time, and revoking kills it at once.
		const member = await person(server, { name: "Member" }, context);
		const full = (await access.tunnelSignIn!({ person: member.person, duration: "8h" }, context)) as {
			url: string;
		};
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const memberRow = rows.find((entry) => entry.purpose === "recovery" && entry.person === member.person)!;
		assert.equal(memberRow.expiresAt, started.expiresAt, "the link ends when the open door closes");
		const memberToken = new URL(full.url).hash.slice(1);
		assert.equal(((await access.revokeLink!({ link: memberRow.link }, context)) as LedgerEntryData).state, "revoked");
		assert.equal((await post(memberToken)).status, 403, "the revoked link signs nobody in");

		// A short time really expires: a 2-second link refuses after its time passes.
		const short = (await access.tunnelSignIn!({ person: member.person, duration: "2s" }, context)) as {
			url: string;
		};
		const shortToken = new URL(short.url).hash.slice(1);
		await sleep(2200);
		assert.equal((await post(shortToken)).status, 403, "the expired link signs nobody in");

		// A newer sign-in link of either kind replaces the person's earlier one, as Pi Roam's device links do.
		const dflt = (await access.tunnelSignIn!({ person: member.person }, context)) as { url: string };
		assert.equal(
			new URL(dflt.url).pathname,
			"/_pi-roam/sign-in/link/",
			"without a duration it is Pi Roam's device link",
		);
		const dfltToken = new URL(dflt.url).hash.slice(1);
		const longer = (await access.tunnelSignIn!({ person: member.person, duration: "2h" }, context)) as {
			url: string;
		};
		const corePost = (value: string) =>
			fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/link/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: value }),
			});
		assert.equal((await corePost(dfltToken)).status, 403, "the longer-lived link replaces the earlier device link");
		const longerToken = new URL(longer.url).hash.slice(1);
		await access.tunnelSignIn!({ person: member.person }, context);
		assert.equal((await post(longerToken)).status, 403, "a newer device link replaces the earlier longer-lived link");

		await assert.rejects(access.tunnelSignIn!({ duration: "91d" }, context), /Not a duration/);
		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("invites a new person (Guest): a Pi invite on its own door route, one use, the door's remaining time, named and signed in on redeem", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await assert.rejects(access.tunnelInvite!({ intendedFor: "Guest" }, context), /off/);
		const started = (await access.tunnelStart!({ duration: "30m" }, context)) as TunnelStateData;
		const doorRoute = routeOf(started.url);
		const made = (await access.tunnelInvite!({ intendedFor: "Guest", role: "participant" }, context)) as {
			url: string;
			hostname: string;
			qr: string;
			svg: string;
		};
		const u = new URL(made.url);
		const route = routeOf(made.url);
		assert.match(route, /^[0-9a-f]{16}$/);
		assert.notEqual(route, doorRoute, "the invite gets a route of its own");
		assert.equal(u.hostname, `${route}.${FAKE_HOST}`);
		assert.equal(u.pathname, "/_pi-roam/invite/");
		const token = u.hash.slice(1);
		assert.ok(token.includes("."), "the invite's token is <invite>.<secret>");
		assert.ok(made.svg.includes("<svg"));
		// Served: the door's route and the invite's route, both at this Pi's port.
		const toml = readFileSync(routesFile(), "utf8");
		assert.ok(toml.includes(`${doorRoute} = "127.0.0.1:${server.port}"`));
		assert.ok(toml.includes(`${route} = "127.0.0.1:${server.port}"`));

		// The door's state lists the invite under its own address, named for Guest; the ledger keeps the opentunnel
		// door with the tunnel's host only (never the route), lasting as long as the door.
		const state = (await access.tunnel!({}, context)) as TunnelStateData;
		assert.equal(state.links.length, 1);
		assert.equal(state.links[0].intendedFor, "Guest");
		assert.equal(state.links[0].purpose, "invite");
		assert.equal(state.links[0].url, made.url);
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const invite = rows.find((entry) => entry.purpose === "invite")!;
		assert.equal(invite.channel, "opentunnel");
		assert.equal(invite.intendedFor, "Guest");
		assert.equal(invite.origin, `https://${FAKE_HOST}`);
		assert.equal(invite.expiresAt, started.expiresAt, "the invite lasts as long as the door");
		assert.equal(invite.state, "live");
		assert.ok(!JSON.stringify(invite).includes(route), "the invite's route is never kept in the ledger");

		// Redeem as the invite page does: a newcomer names themself Guest, joins with the role and is signed in.
		const post = (name: string) =>
			fetch(`http://127.0.0.1:${server.port}/_pi-roam/invite/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token, name }),
			});
		const redeemed = await post("Guest");
		assert.equal(redeemed.status, 200);
		const answer = (await redeemed.json()) as { token?: string; open?: string };
		assert.equal(typeof answer.token, "string", "the newcomer is signed in");
		const people = (await access.who!({}, context)) as readonly WhoRowData[];
		assert.ok(
			people.some((row) => row.name === "Guest"),
			"Guest is now a person of this Pi",
		);
		// One use: the spent invite signs nobody in again.
		const again = await post("Guest");
		assert.equal(again.status, 403, "a one-use invite is spent by its first redemption");

		await access.tunnelStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("signInLink on the tailnet: owner-login and recovery at https://<hostname>, each revoked by forgetting the device link", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const status = (await access.refresh!({}, context)) as StatusData;
		if (status.hostname === "") {
			// No Tailscale on this machine: the tailnet door refuses with its reason rather than making a broken link.
			await assert.rejects(access.signInLink!({ via: "tailnet" }, context), /tailnet hostname/);
			await assert.rejects(
				access.inviteNewLink!({ via: "tailnet", intendedFor: "Guest" }, context),
				/tailnet hostname/,
			);
			return;
		}
		const origin = `https://${status.hostname}`;
		const ownerPrincipal = await owner(server, context);
		const mine = (await access.signInLink!({ via: "tailnet" }, context)) as {
			url: string;
			hostname: string;
			svg: string;
		};
		assert.ok(mine.url.startsWith(`${origin}/_pi-roam/sign-in/link/#${ownerPrincipal.person}.`));
		assert.equal(mine.hostname, status.hostname);
		assert.ok(mine.svg.includes("<svg"));
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const ownerRow = rows[0];
		assert.equal(ownerRow.purpose, "owner-login");
		assert.equal(ownerRow.person, ownerPrincipal.person);
		assert.equal(ownerRow.origin, origin);
		assert.equal(ownerRow.channel, status.funnelOn ? "funnel" : "tailnet");
		assert.equal(ownerRow.state, "live");
		// Revoking the owner's sign-in link forgets the owner's device link: its token no longer signs anyone in.
		const ownerToken = new URL(mine.url).hash.slice(1);
		const ownerRevoked = (await access.revokeLink!({ link: ownerRow.link }, context)) as LedgerEntryData;
		assert.equal(ownerRevoked.state, "revoked");
		const ownerRedeem = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/link/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: ownerToken }),
		});
		assert.equal(ownerRedeem.status, 403, "the forgotten owner device link no longer signs anyone in");

		// A recovery sign-in link for a person, its ledger row on this door, revoked by forgetting the device link.
		const member = await person(server, { name: "Member" }, context);
		const theirs = (await access.signInLink!({ via: "tailnet", person: member.person }, context)) as { url: string };
		const token = new URL(theirs.url).hash.slice(1);
		assert.ok(token.startsWith(`${member.person}.`));
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const row = rows.find((entry) => entry.purpose === "recovery" && entry.person === member.person)!;
		assert.equal(row.origin, origin);
		assert.equal(row.state, "live");
		const revoked = (await access.revokeLink!({ link: row.link }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked");
		const redeem = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/link/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token }),
		});
		assert.equal(redeem.status, 403, "the forgotten device link no longer signs anyone in");
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(rows.find((entry) => entry.link === row.link)!.state, "revoked");
		await assert.rejects(access.revokeLink!({ link: row.link }, context), /not live/);
	} finally {
		await server.close(context);
	}
});

it("inviteNewLink on the tailnet: a Pi invite at https://<hostname> lasting 7 days; a Share invite row is not revoked here", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const status = (await access.refresh!({}, context)) as StatusData;
		if (status.hostname === "") return;
		const origin = `https://${status.hostname}`;
		const made = (await access.inviteNewLink!({ via: "tailnet", intendedFor: "Guest", role: "viewer" }, context)) as {
			url: string;
			hostname: string;
		};
		const u = new URL(made.url);
		assert.equal(u.origin, origin);
		assert.equal(u.pathname, "/_pi-roam/invite/");
		assert.equal(made.hostname, status.hostname);
		const token = u.hash.slice(1);
		assert.ok(token.includes("."), "the invite's token is <invite>.<secret>");
		const rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const row = rows[0];
		assert.equal(row.purpose, "invite");
		assert.equal(row.channel, status.funnelOn ? "funnel" : "tailnet");
		assert.equal(row.intendedFor, "Guest");
		assert.equal(row.origin, origin);
		assert.ok(row.expiresAt !== null && row.expiresAt > Date.now() + 6 * 86400_000, "a tailnet invite lasts 7 days");
		await assert.rejects(access.revokeLink!({ link: row.link }, context), /Share/);
		const redeem = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/invite/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token, name: "Guest" }),
		});
		assert.equal(redeem.status, 200);
	} finally {
		await server.close(context);
	}
});

it("revokeLink: an OpenTunnel link route dies at once, a route's owner sign-in link too, the door's own row is refused, the bridge row stops the bridge", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await access.tunnelStart!({ duration: "30m" }, context);
		const made = (await access.tunnelLink!(
			{ url: "http://127.0.0.1:3000/_pi-roam/invite/abc", intendedFor: "Guest" },
			context,
		)) as { url: string };
		const route = routeOf(made.url);
		let rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const invite = rows.find((entry) => entry.purpose === "invite")!;
		const revoked = (await access.revokeLink!({ link: invite.link }, context)) as LedgerEntryData;
		assert.equal(revoked.state, "revoked");
		assert.ok(!readFileSync(routesFile(), "utf8").includes(`${route} =`), "the route dies at once");
		// The door's own row: rotate or stop it, not a plain revoke.
		const doorRow = rows.find((entry) => entry.purpose === "door")!;
		await assert.rejects(access.revokeLink!({ link: doorRow.link }, context), /door's own address/);
		// A sign-in link at the door's own address (not a route of its own): revoking it forgets the device link.
		const signIn = (await access.tunnelSignIn!({}, context)) as { url: string };
		rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		const ownerRow = rows.find((entry) => entry.purpose === "owner-login")!;
		assert.equal(((await access.revokeLink!({ link: ownerRow.link }, context)) as LedgerEntryData).state, "revoked");
		const ownerRedeem = await fetch(`http://127.0.0.1:${server.port}/_pi-roam/sign-in/link/`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: new URL(signIn.url).hash.slice(1) }),
		});
		assert.equal(ownerRedeem.status, 403, "the revoked sign-in link no longer signs anyone in");
		await access.tunnelStop!({}, context);

		// The tailcat bridge's ledger row: revoking it stops the bridge.
		const fakeTailcat = join(DIR, "tailcat");
		writeFileSync(
			fakeTailcat,
			'#!/bin/sh\necho "{\\"listenAddr\\":\\"tcFAKE$$\\"}"\necho "[peer] allowed key=nodekey:fake" >&2\ni=0\nwhile [ $i -lt 300 ]; do sleep 1; i=$((i+1)); done\n',
			{ mode: 0o755 },
		);
		const before = process.env.TAILCAT_BIN;
		process.env.TAILCAT_BIN = fakeTailcat;
		try {
			await access.bridgeStart!({ duration: "30m", intendedFor: "Bridge test" }, context);
			rows = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
			const bridgeRow = rows.find((entry) => entry.purpose === "bridge")!;
			assert.equal(bridgeRow.state, "live");
			const off = (await access.revokeLink!({ link: bridgeRow.link }, context)) as LedgerEntryData;
			assert.equal(off.state, "revoked");
			const bridge = (await access.bridge!({}, context)) as { on: boolean };
			assert.equal(bridge.on, false, "revoking the bridge's ledger row stops the bridge");
		} finally {
			if (before === undefined) delete process.env.TAILCAT_BIN;
			else process.env.TAILCAT_BIN = before;
		}
	} finally {
		await server.close(context);
	}
});

it("two concurrent links both survive: the door's state and the routes file keep both routes", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		await access.tunnelStart!({ duration: "30m", intendedFor: "Concurrent" }, context);
		try {
			const [first, second] = (await Promise.all([
				access.tunnelLink!({ url: "http://127.0.0.1:3000/_pi-roam/invite/one", intendedFor: "One" }, context),
				access.tunnelLink!({ url: "http://127.0.0.1:3000/_pi-roam/invite/two", intendedFor: "Two" }, context),
			])) as { url: string }[];
			const state = (await access.tunnel!({}, context)) as TunnelStateData;
			assert.equal(state.links.length, 2, "both concurrent links are in the door's state");
			const routes = readFileSync(routesFile(), "utf8");
			assert.ok(routes.includes(`${routeOf(first.url)} =`), "the first link's route is served");
			assert.ok(routes.includes(`${routeOf(second.url)} =`), "the second link's route is served");
		} finally {
			await access.tunnelStop!({}, context);
		}
	} finally {
		await server.close(context);
	}
});
