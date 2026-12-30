// The tailcat bridge: a child `tailcat serve` sharing this Pi's own port behind one ephemeral address. On a whole
// test server (a real port), with a stand-in `tailcat` script (`$TAILCAT_BIN`): starting records the ledger and
// answers the address, command and QR; the child is the bridge (stopping kills it, a second start replaces the
// first, and the closing time closes it of itself).

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ACCESS_KIND, AccessKind, type BridgeStateData, type LedgerEntryData } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// The tests' own cache: a temp dir, so the real cache (and a real running bridge) is never touched.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "remote-roam-test-cache-"));
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE_DIR;
delete process.env.TAILSCALE_ROAM_CACHE;

// A stand-in tailcat: prints the address JSON on stdout like `tailcat serve --json`, one access-log line on stderr,
// and stays alive until signalled. Its address carries its pid, so a case can see a fresh child each run.
const DIR = mkdtempSync(join(tmpdir(), "tailcat-fake-"));
const FAKE = join(DIR, "tailcat");
writeFileSync(
	FAKE,
	'#!/bin/sh\necho "{\\"listenAddr\\":\\"tcFAKE$$\\"}"\necho "[peer] allowed key=nodekey:fake" >&2\ni=0\nwhile [ $i -lt 600 ]; do sleep 1; i=$((i+1)); done\n',
	{ mode: 0o755 },
);
chmodSync(FAKE, 0o755);
const previousBin = process.env.TAILCAT_BIN;
process.env.TAILCAT_BIN = FAKE;
after(() => {
	if (previousBin === undefined) delete process.env.TAILCAT_BIN;
	else process.env.TAILCAT_BIN = previousBin;
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(DIR, { recursive: true, force: true });
	rmSync(CACHE_DIR, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function untilDead(pid: number): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (!alive(pid)) return;
		await sleep(100);
	}
	assert.fail(`the tailcat child ${pid} is still alive`);
}

/** The seeded access thing, held by the owner on a test server. */
async function accessOf(server: Awaited<ReturnType<typeof testServer>>) {
	const ownerPrincipal = await owner(server, context);
	const ownerClient = await server.client(ownerPrincipal, context);
	const things = await ownerClient.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" }, context);
	const listed = await things.list.watch(context);
	listed.start(async () => {});
	// The list's watch answers with what it has; the seeded thing comes with its first frame.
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

it("the bridge starts on Pi Roam's port: address, command, QR, the ledger's bridge row — and stopping kills the child", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.bridgeStart!(
			{ duration: "30m", intendedFor: "Real Name (Member)" },
			context,
		)) as BridgeStateData;
		assert.equal(started.on, true);
		assert.ok(started.address.startsWith("tcFAKE"), "the address comes from tailcat's stdout JSON");
		const pid = Number(started.address.slice("tcFAKE".length));
		assert.ok(Number.isInteger(pid) && pid > 1, "the stand-in's address carries its pid");
		assert.ok(started.expiresAt !== null && started.expiresAt > Date.now(), "the closing time is in the future");
		assert.equal(started.command, `tailcat forward --open-browser ${started.address} 0:${server.port}`);
		assert.ok(started.svg.includes("<svg"), "the address comes as a QR code too");
		assert.equal(started.error, null);
		// The access-log line reaches the state a beat after the address (stderr vs stdout): wait for it.
		let logged: BridgeStateData["log"] = [];
		for (let i = 0; i < 200 && logged.length === 0; i++) {
			logged = ((await access.bridge!({}, context)) as BridgeStateData).log;
			if (logged.length === 0) await sleep(50);
		}
		assert.equal(logged.length, 1, "the access log is kept");
		assert.equal(logged[0].kind, "peer");
		assert.equal(logged[0].text, "allowed key=nodekey:fake");
		assert.ok(logged[0].at > 0, "the log line carries when it arrived");

		// The ledger: a bridge row for Real Name (Member), never the address itself.
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		assert.equal(entries[0].purpose, "bridge");
		assert.equal(entries[0].channel, "bridge");
		assert.equal(entries[0].intendedFor, "Real Name (Member)");
		assert.equal(entries[0].expiresAt, started.expiresAt);
		assert.equal(entries[0].state, "live");
		assert.equal(entries[0].uses, 1, "the bridge's ledger row notes its access-log activity");
		assert.ok(entries[0].lastUsedAt !== null);
		assert.ok(
			!JSON.stringify(entries[0]).includes(started.address),
			"the address is a secret and is not kept in the ledger",
		);

		// A second start replaces the first: a fresh address (a fresh child), the old one dead.
		const again = (await access.bridgeStart!({ duration: "30m" }, context)) as BridgeStateData;
		assert.equal(again.on, true);
		assert.notEqual(again.address, started.address, "every run gets its own child, its own ephemeral address");
		await untilDead(pid);
		const pid2 = Number(again.address.slice("tcFAKE".length));
		assert.ok(alive(pid2), "the replacement is running");

		// Reading the state.
		const reading = (await access.bridge!({}, context)) as BridgeStateData;
		assert.equal(reading.on, true);
		assert.equal(reading.address, again.address);

		// Stopping: off, no address, the child gone.
		const stopped = (await access.bridgeStop!({}, context)) as BridgeStateData;
		assert.equal(stopped.on, false);
		assert.equal(stopped.address, "");
		await untilDead(pid2);
	} finally {
		await server.close(context);
	}
});

it("a 90-day bridge does not overflow Node's timer and stays open", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.bridgeStart!({ duration: "90d" }, context)) as BridgeStateData;
		assert.equal(started.on, true);
		assert.ok(started.expiresAt !== null && started.expiresAt > Date.now() + 89 * 86_400_000);
		await sleep(150);
		const still = (await access.bridge!({}, context)) as BridgeStateData;
		assert.equal(still.on, true, "a 90-day bridge stays open");
		await access.bridgeStop!({}, context);
	} finally {
		await server.close(context);
	}
});

it("the bridge closes of itself at its time (the dead-man's switch)", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const access = await accessOf(server);
		const started = (await access.bridgeStart!({ duration: "2s" }, context)) as BridgeStateData;
		assert.equal(started.on, true);
		const pid = Number(started.address.slice("tcFAKE".length));
		await sleep(2600);
		const after = (await access.bridge!({}, context)) as BridgeStateData;
		assert.equal(after.on, false, "past its time the bridge closed itself");
		assert.equal(after.address, "");
		await untilDead(pid);
	} finally {
		await server.close(context);
	}
});
