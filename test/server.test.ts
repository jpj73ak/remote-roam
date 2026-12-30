// The access kind on the server: the seeded thing is there; it is Admin's alone (a Viewer, Participant or Editor has
// no tick of the kind — it is neither listed for them nor read), and an Admin's refresh answers the state (the
// `tailscale` calls run against this machine's CLI; a machine without one fails the refresh's method into
// `lastError`, which is the state the kind keeps on such a machine).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { AccessKind } from "../contract.ts";
import accessServer from "../server.ts";
import { markerClear, markerRead, markerWrite } from "../tailscale.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// The tests' own cache: a temp dir, so the real cache is never touched.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "remote-roam-test-cache-"));
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE_DIR;
delete process.env.TAILSCALE_ROAM_CACHE;
after(() => {
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(CACHE_DIR, { recursive: true, force: true });
});

let k: KindServer<typeof AccessKind>;
beforeEach(async () => {
	k = await kindServer({ name: "remote.roam", root: ROOT, server: accessServer }, AccessKind, context);
});
afterEach(() => k.close());

it("seeds the one access thing, and only an Admin sees or reads it: a Viewer, Participant or Editor gets no tick", async () => {
	const access = await k.thingIn(k.pi);
	assert.notEqual(access, undefined);
	// The state names this Pi's addresses and every device on the tailnet: no role below Admin gets a tick of the kind,
	// so the thing is not listed for them (`#seesThing` asks for one) and nothing of it can be held or read.
	for (const role of ["viewer", "participant", "editor"] as const) {
		const guest = await k.person(`Guest ${role}`);
		await k.role(k.pi, access, { kind: "person", person: guest.person }, role);
		// No tick of the kind: nothing of the thing can be held (and a list, which asks for a tick, leaves it out).
		await assert.rejects(async () => {
			await k.holding(guest, k.pi, access, async () => {});
		}, /nothing given here/);
	}
	const admin = await k.person("Admin");
	await k.role(k.pi, access, { kind: "person", person: admin.person }, "admin");
	const ticks = await k.granted(admin, k.pi, access);
	assert.ok(ticks.includes("read"), "an Admin reads the state");
	assert.ok(ticks.includes("control"), "an Admin controls it");
	await k.holding(admin, k.pi, access, async (ref, ctx) => {
		// The seeded row starts empty: the hostname is answered once something refreshes it.
		await until(ref.hostname!, (hostname) => typeof hostname === "string", within("the hostname", ctx));
	});
});

it("an Admin's refresh answers the whole state and stores it", async () => {
	const owner = await k.person("Owner");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: owner.person }, "admin");
	await k.holding(owner, k.pi, access, async (ref, ctx) => {
		const status = await ref.refresh!({}, ctx);
		assert.equal(typeof status.hostname, "string");
		assert.equal(typeof status.updatedAt, "number");
		await until(ref.updatedAt!, (at) => at === status.updatedAt, within("the updatedAt", ctx));
	});
});

it("the funnel marker lives in a private cache directory and is kept 0600", () => {
	const until = Date.now() + 60_000;
	chmodSync(CACHE_DIR, 0o755);
	markerWrite(until);
	try {
		assert.equal(markerRead(), until);
		assert.equal(statSync(CACHE_DIR).mode & 0o777, 0o700, "the cache directory is private");
		assert.equal(statSync(join(CACHE_DIR, "funnel.json")).mode & 0o777, 0o600, "the marker is private");
	} finally {
		markerClear();
	}
	assert.equal(markerRead(), null);
});
