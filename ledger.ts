// The link ledger's storage: one row per link or QR minted here — what it was for, who the owner said it was for (and
// the person it is bound to), the door it was made to travel, when it was made and when it stops working of itself.
// Server code only: it checks no caller (the access kind's control tick decides who reaches it).

import {
	and,
	arr,
	EpochMs,
	epochNow,
	epochOf,
	eq,
	evolveTable,
	type FacetHost,
	int,
	isNull,
	method,
	nul,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	query,
	type Static,
	str,
	union,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { LedgerRow, type LedgerRowData, LinkChannel, LinkId, LinkPurpose } from "./contract.ts";
import { roamPlugin } from "./plugin.ts";

/** A link as it is logged: everything of a ledger row but its id and its replacement, which the store decides. */
export const NewLink = obj({
	purpose: LinkPurpose,
	person: union([nul(), PersonId]),
	intendedFor: str({ max: 300 }),
	channel: LinkChannel,
	origin: str({ max: 400 }),
	expiresAt: union([nul(), EpochMs]),
	/** A NetBird setup key row's key id (a plain id — never the key's plain text); absent on every other row. */
	netbirdKey: opt(str({ max: 200 })),
	/** A Headscale join key row's key id (a plain id — never the key's plain text); absent on every other row. */
	headscaleKey: opt(str({ max: 200 })),
});
export type NewLinkData = Static<typeof NewLink>;

/** One row per link minted here, as the columns stood at version 1 (the release's base, kept for the migration). */
const LinksV1 = roamPlugin.table("links", {
	version: 1,
	columns: {
		link: LinkId,
		purpose: str<LinkPurpose>(),
		person: opt(PersonId),
		intendedFor: str(),
		channel: str<LinkChannel>(),
		origin: str(),
		madeAt: EpochMs,
		expiresAt: opt(EpochMs),
		replacedAt: opt(EpochMs),
	},
	key: ["link"],
	indexes: { by_made: ["madeAt"] },
});
/**
 * Version 2 adds `netbirdKey` — a NetBird setup key row's key id. An `opt` column, so the change is additive: rows
 * written before it (every row of 0.2.4 and earlier) keep reading with it simply absent, and no data step is needed.
 */
const LinksV2 = evolveTable(LinksV1, (t) => t.add("netbirdKey", opt(str())));
/**
 * Version 3 adds `headscaleKey` — a Headscale join key row's key id. Again an `opt` column, additive the same way:
 * rows written before it (every row of 0.1.0's earlier commits) keep reading with it simply absent.
 */
const LinksV3 = evolveTable(LinksV2, (t) => t.add("headscaleKey", opt(str())));
/** Version 4 adds `uses` — how many times the link has been put to use. Additive (an `opt` column). */
const LinksV4 = evolveTable(LinksV3, (t) => t.add("uses", opt(int())));
/** Version 5 adds `lastUsedAt` — when the link was last used. Additive (an `opt` column). */
const Links = evolveTable(LinksV4, (t) => t.add("lastUsedAt", opt(EpochMs)));

/**
 * The ledger's writes and reads: `log` records a freshly minted link (answering its new id), and a newer link of a
 * kind that takes its older one's place — any owner login, a recovery link for the same person — marks the older
 * `replacedAt`; `recent` answers the newest rows first.
 */
export const LedgerStore = roamPlugin.local("ledger", {
	version: 1,
	params: {},
	members: {
		/** Records one minted link and answers its id. */
		log: method(obj({ link: NewLink }), LinkId),
		/** The newest `limit` rows (100 by default, at most 200), newest first. */
		recent: method(obj({ limit: opt(int()) }), arr(LedgerRow, { max: 200 })),
		/** One row by its link id; `null` when it is not in the ledger. */
		get: method(obj({ link: LinkId }), union([nul(), LedgerRow])),
		/** Puts the owner's words for who link `link` is for on its row (again); answers the row as it now stands. */
		relabel: method(obj({ link: LinkId, intendedFor: str({ max: 300 }) }), LedgerRow),
		/** Takes one row out of the ledger (history the owner cleared); answers null. */
		remove: method(obj({ link: LinkId }), nul()),
		/** Moves the listed rows' closing time out to `expiresAt` (the door's own row and its live links, on extend). */
		extend: method(obj({ links: arr(LinkId, { max: 200 }), expiresAt: EpochMs }), nul()),
		/**
		 * Notes activity on a row: without `uses`, one more use at `at` (now by default); with `uses`, an absolute count
		 * (the newest tally) and the latest `at` that goes with it — `max` keeps a later count or time. Answers null.
		 */
		activity: method(obj({ link: LinkId, at: opt(EpochMs), uses: opt(int({ min: 0 })) }), nul()),
	},
});

/** Serves `LedgerStore` on `host`. */
export function serveLedger(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(LedgerStore, (_params, self) => {
		const links = self.table(Links);
		/** A stored row as the ledger reads it: its absent optionals as `null`, a NetBird or Headscale key id as itself absent. */
		const toRow = (row: {
			link: LinkId;
			purpose: LinkPurpose;
			person?: PersonId;
			intendedFor: string;
			channel: LinkChannel;
			origin: string;
			madeAt: EpochMs;
			expiresAt?: EpochMs;
			replacedAt?: EpochMs;
			netbirdKey?: string;
			headscaleKey?: string;
			uses?: number;
			lastUsedAt?: EpochMs;
		}): LedgerRowData => ({
			link: row.link,
			purpose: row.purpose,
			person: row.person ?? null,
			intendedFor: row.intendedFor,
			channel: row.channel,
			origin: row.origin,
			madeAt: row.madeAt,
			expiresAt: row.expiresAt ?? null,
			replacedAt: row.replacedAt ?? null,
			lastUsedAt: row.lastUsedAt ?? null,
			uses: row.uses ?? 0,
			...(row.netbirdKey === undefined ? {} : { netbirdKey: row.netbirdKey }),
			...(row.headscaleKey === undefined ? {} : { headscaleKey: row.headscaleKey }),
		});
		return {
			log: ({ link }, ctx) =>
				self.tx(async (tx) => {
					const madeAt = epochNow();
					const id = uuidv7() as LinkId;
					// A newer link of a kind that puts its older one out of use: any owner login (Pi keeps one); a recovery
					// link per person (Pi keeps one device link per person, a newer one making the older invalid). Marked
					// before the new row is written: a write of the same transaction counts in the condition.
					if (link.purpose === "owner-login" || link.purpose === "bridge") {
						// One owner login (Pi keeps one); one bridge (a fresh bridge run replaces the last).
						const purpose = link.purpose;
						tx.updateWhere(links, (row) => and(eq(row.purpose, purpose), isNull(row.replacedAt)), {
							replacedAt: madeAt,
						});
					} else if (link.purpose === "recovery" && link.person !== null) {
						const person = link.person;
						tx.updateWhere(
							links,
							(row) => and(eq(row.purpose, "recovery"), eq(row.person, person), isNull(row.replacedAt)),
							{ replacedAt: madeAt },
						);
					}
					tx.put(links, {
						link: id,
						purpose: link.purpose,
						intendedFor: link.intendedFor,
						channel: link.channel,
						origin: link.origin,
						madeAt,
						...(link.person === null ? {} : { person: link.person }),
						...(link.expiresAt === null ? {} : { expiresAt: link.expiresAt }),
						...(link.netbirdKey === undefined ? {} : { netbirdKey: link.netbirdKey }),
						...(link.headscaleKey === undefined ? {} : { headscaleKey: link.headscaleKey }),
					});
					return id;
				}, ctx),
			recent: ({ limit }, ctx) =>
				self.tx(async (tx) => {
					const count = Math.min(Math.max(limit ?? 100, 1), 200);
					const page = await tx.page(
						links,
						query(Links)
							.orderBy((row) => row.madeAt, "desc")
							.orderBy((row) => row.link, "desc"),
						count,
					);
					return page.items.map(toRow);
				}, ctx),
			get: ({ link }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(links, { link });
					return row === undefined ? null : toRow(row);
				}, ctx),
			relabel: ({ link, intendedFor }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(links, { link });
					if (row === undefined) throw new Error("That link is no longer in the ledger.");
					tx.update(links, { link }, { intendedFor });
					return toRow({ ...row, intendedFor });
				}, ctx),
			remove: ({ link }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(links, (row) => eq(row.link, link));
					return null;
				}, ctx),
			extend: ({ links: rows, expiresAt }, ctx) =>
				self.tx(async (tx) => {
					for (const link of rows) tx.updateWhere(links, (row) => eq(row.link, link), { expiresAt });
					return null;
				}, ctx),
			activity: ({ link, at, uses }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(links, { link });
					if (row === undefined) return null;
					const oldUses = row.uses ?? 0;
					const oldLast = row.lastUsedAt ?? 0;
					const nextUses = uses === undefined ? oldUses + 1 : Math.max(oldUses, uses);
					const nextLast = Math.max(oldLast, at ?? (uses === undefined ? epochNow() : 0));
					if (nextUses === oldUses && nextLast === oldLast) return null;
					tx.update(links, { link }, { uses: nextUses, lastUsedAt: epochOf(nextLast) });
					return null;
				}, ctx),
		};
	});
}
