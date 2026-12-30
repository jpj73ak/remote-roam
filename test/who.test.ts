// Who's who: the owner's words for who the people here really are ("Member is Real Name"), kept per person — the person's
// own name is never touched, viewers hold none of it, and a name that is nobody's is refused. Server tests on the
// kind's own store (`kindServer`).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type PersonId } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { AccessKind, type WhoRowData } from "../contract.ts";
import accessServer from "../server.ts";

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

it("the owner names who a person really is — Member is Real Name — without touching the person's own name", async () => {
	const ownerPerson = await k.person("Owner");
	const member = await k.person("Member");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: ownerPerson.person }, "admin");
	await k.holding(ownerPerson, k.pi, access, async (ref, ctx) => {
		let rows = (await ref.who!({}, ctx)) as readonly WhoRowData[];
		const before = rows.find((row) => row.person === member.person);
		assert.notEqual(before, undefined, "the person is listed");
		assert.equal(before!.name, "Member");
		assert.equal(before!.alias, "");
		assert.equal(before!.owner, false);

		const set = (await ref.aliasPerson!({ person: member.person, alias: "  Real Name  " }, ctx)) as WhoRowData;
		assert.deepEqual(set, { person: member.person, name: "Member", alias: "Real Name", owner: false });
		rows = (await ref.who!({}, ctx)) as readonly WhoRowData[];
		const after = rows.find((row) => row.person === member.person);
		assert.equal(after!.name, "Member", "the person's own name is theirs: the alias never changes it");
		assert.equal(after!.alias, "Real Name");
		// By name: Owner, then Member.
		assert.deepEqual(
			rows.map((row) => row.name),
			[...rows.map((row) => row.name)].sort((a, b) => a.localeCompare(b)),
		);

		// An empty alias clears the owner's word.
		const cleared = (await ref.aliasPerson!({ person: member.person, alias: "" }, ctx)) as WhoRowData;
		assert.equal(cleared.alias, "");
		rows = (await ref.who!({}, ctx)) as readonly WhoRowData[];
		assert.equal(rows.find((row) => row.person === member.person)!.alias, "");

		// A person no longer in this Pi is refused, not noted.
		await assert.rejects(ref.aliasPerson!({ person: "no-such-person" as PersonId, alias: "X" }, ctx));
	});
});

it("a viewer holds none of Who's who: the access thing gives them no tick of the kind", async () => {
	const viewer = await k.person("Viewer");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: viewer.person }, "viewer");
	// No tick of the kind: nothing of the thing can be held (and a list, which asks for a tick, leaves it out).
	await assert.rejects(async () => {
		await k.holding(viewer, k.pi, access, async () => {});
	}, /nothing given here/);
});
