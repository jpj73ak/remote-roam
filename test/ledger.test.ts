// The link ledger: every link or QR made through the panel or the tools is recorded with who the owner said it was for
// (and the person it is bound to), the door it was minted to travel, and when; a newer link of a kind that replaces
// its older one (an owner login; a recovery link for the same person) marks the older one replaced. Server tests: the
// kind's own store on SQLite (`kindServer`), and a whole test server for the owner-only recovery remote.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, owner, person, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ACCESS_KIND, AccessKind, type LedgerEntryData, type LinkId, SignInRecovery } from "../contract.ts";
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

const INVITE_URL = "http://127.0.0.1:3000/_pi-roam/invite/abc";

let k: KindServer<typeof AccessKind>;
beforeEach(async () => {
	k = await kindServer({ name: "remote.roam", root: ROOT, server: accessServer }, AccessKind, context);
});
afterEach(() => k.close());

it("an invite link is recorded with who it is for, the door it was minted to travel and the origin it opens at", async () => {
	const ownerPerson = await k.person("Owner");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: ownerPerson.person }, "admin");
	await k.holding(ownerPerson, k.pi, access, async (ref, ctx) => {
		const status = await ref.refresh!({}, ctx);
		const answer = await ref.inviteLink!({ url: INVITE_URL, intendedFor: "Real Name (Member)" }, ctx);
		const entries = (await ref.ledger!({}, ctx)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		const entry = entries[0];
		assert.equal(entry.purpose, "invite");
		assert.equal(entry.intendedFor, "Real Name (Member)");
		assert.equal(entry.person, null);
		assert.equal(entry.channel, status.funnelOn ? "funnel" : "tailnet");
		assert.equal(entry.origin, new URL(answer.url).origin);
		assert.equal(entry.state, "live");
		assert.equal(entry.expiresAt, null);
		assert.equal(entry.replacedAt, null);
		assert.ok(
			entry.madeAt <= Date.now() && entry.madeAt > Date.now() - 60_000,
			"the entry is dated when it was made",
		);
	});
});

it("an invite link bound to a person takes their name when none is typed, and a link left unnamed is kept unnamed", async () => {
	const ownerPerson = await k.person("Owner");
	const member = await k.person("Member");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: ownerPerson.person }, "admin");
	await k.holding(ownerPerson, k.pi, access, async (ref, ctx) => {
		await ref.inviteLink!({ url: INVITE_URL, person: member.person }, ctx);
		let entries = (await ref.ledger!({}, ctx)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		assert.equal(entries[0].intendedFor, "Member", "the bound person's name stands in for an empty name");
		assert.equal(entries[0].person, member.person);

		await ref.inviteLink!({ url: INVITE_URL }, ctx);
		entries = (await ref.ledger!({}, ctx)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 2);
		assert.equal(entries[0].intendedFor, "", "a link made without a name is kept unnamed, newest first");
		assert.equal(entries[0].person, null);
		assert.equal(entries[0].state, "live", "a newer invite link replaces no older one");
		assert.equal(entries[1].intendedFor, "Member");
		assert.equal(entries[1].state, "live");
	});
});

it("a viewer holds no ledger at all: the access thing gives them no tick of the kind", async () => {
	const viewer = await k.person("Viewer");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: viewer.person }, "viewer");
	// No tick of the kind: nothing of the thing can be held (and a list, which asks for a tick, leaves it out).
	await assert.rejects(async () => {
		await k.holding(viewer, k.pi, access, async () => {});
	}, /nothing given here/);
});

it("relabel changes who we think a link is for, and never the person it is bound to", async () => {
	const ownerPerson = await k.person("Owner");
	const member = await k.person("Member");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: ownerPerson.person }, "admin");
	await k.holding(ownerPerson, k.pi, access, async (ref, ctx) => {
		await ref.inviteLink!({ url: INVITE_URL, intendedFor: "Member", person: member.person }, ctx);
		const link = ((await ref.ledger!({}, ctx)) as readonly LedgerEntryData[])[0].link;
		const updated = (await ref.relabel!({ link, intendedFor: "  Real Name (Member)  " }, ctx)) as LedgerEntryData;
		assert.equal(updated.link, link);
		assert.equal(updated.intendedFor, "Real Name (Member)", "the owner's words are trimmed and kept");
		assert.equal(updated.person, member.person, "the person the link is bound to stays");
		assert.equal(updated.purpose, "invite");
		assert.equal(updated.state, "live");
		let entries = (await ref.ledger!({}, ctx)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 1);
		assert.equal(entries[0].intendedFor, "Real Name (Member)");

		// An empty name sets the link back to unnamed.
		const cleared = (await ref.relabel!({ link, intendedFor: "" }, ctx)) as LedgerEntryData;
		assert.equal(cleared.intendedFor, "");
		entries = (await ref.ledger!({}, ctx)) as readonly LedgerEntryData[];
		assert.equal(entries[0].intendedFor, "");

		// A link that is not in the ledger is refused, not invented.
		await assert.rejects(ref.relabel!({ link: "no-such-link" as LinkId, intendedFor: "X" }, ctx));
	});
});

it("a recovery link is bound to its person, names them, and a newer recovery link for the same person replaces the older", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const ownerPrincipal = await owner(server, context);
		const ownerClient = await server.client(ownerPrincipal, context);
		const recovery = await ownerClient.get(SignInRecovery, {}, context);
		const guest = await person(server, { name: "Member" }, context);
		const origin = `http://127.0.0.1:${server.port}`;

		await recovery.makeLink({ person: guest.person, origin }, context);
		await recovery.makeLink({ person: guest.person, origin, intendedFor: "Real Name (Member)" }, context);

		// The ledger, through the access thing the recovery remote shares the plugin with.
		const things = await ownerClient.get(
			ThingsList,
			{ workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" },
			context,
		);
		const listed = await things.list.watch(context);
		const row = listed.value.rows.find((candidate: { hidden: boolean }) => !candidate.hidden);
		await listed.stop();
		assert.notEqual(row, undefined, "the seeded access thing is in Pi");
		const access = await ownerClient.get(
			AccessKind.contract,
			{ workspace: PI_WORKSPACE, thing: row!.thing as ThingId },
			context,
		);
		const entries = (await access.ledger!({}, context)) as readonly LedgerEntryData[];
		assert.equal(entries.length, 2);
		const [newer, older] = entries;
		assert.equal(newer.purpose, "recovery");
		assert.equal(newer.person, guest.person);
		assert.equal(newer.intendedFor, "Real Name (Member)");
		assert.equal(newer.state, "live");
		assert.ok(
			newer.expiresAt !== null && newer.expiresAt > Date.now(),
			"a recovery link lasts minutes, in the future",
		);
		assert.equal(older.purpose, "recovery");
		assert.equal(older.intendedFor, "Member", "the person's own name stood in for an empty name");
		assert.equal(older.state, "replaced", "a newer device link for the same person puts the older one out of use");
		recovery.release();
	} finally {
		await server.close(context);
	}
});
