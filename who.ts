// Who's who: the owner's own words for who the people here really are — "Member is Real Name". Keyed by person, the owner's
// claim alone (a person's name stays their own; nothing here changes it). Server code only: it checks no caller (the
// access kind's control tick decides who reaches it).

import {
	arr,
	EpochMs,
	epochNow,
	type FacetHost,
	method,
	nul,
	obj,
	PersonId,
	type PiRoamPrincipal,
	query,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { roamPlugin } from "./plugin.ts";

/** One person the owner has a word for: who they are, in the owner's terms. */
export const WhoNote = obj({ person: PersonId, alias: str({ max: 200 }) });
export type WhoNoteData = Static<typeof WhoNote>;

/** One row per person the owner has a word for; `""` clears the word (its row goes). */
const Names = roamPlugin.table("names", {
	version: 1,
	columns: { person: PersonId, alias: str(), at: EpochMs },
	key: ["person"],
});

/** The owner's words for people: all of them, one by one, and the one write. */
export const WhoStore = roamPlugin.local("who", {
	version: 1,
	params: {},
	members: {
		/** Every person the owner has a word for. */
		all: method(obj({}), arr(WhoNote, { max: 1000 })),
		/** One person's word: `""` while they have none. */
		of: method(obj({ person: PersonId }), obj({ alias: str() })),
		/** Puts the owner's words for `person` (`""` clears them); answers nothing. */
		set: method(obj({ person: PersonId, alias: str({ max: 200 }) }), nul()),
	},
});

/** Serves `WhoStore` on `host`. */
export function serveWho(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(WhoStore, (_params, self) => {
		const names = self.table(Names);
		return {
			all: (_input, ctx) =>
				self.tx(async (tx) => {
					const page = await tx.page(names, query(Names), 1000);
					return page.items.map((row) => ({ person: row.person, alias: row.alias }));
				}, ctx),
			of: ({ person }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(names, { person });
					return { alias: row?.alias ?? "" };
				}, ctx),
			set: ({ person, alias }, ctx) =>
				self.tx(async (tx) => {
					if (alias === "") tx.delete(names, { person });
					else tx.put(names, { person, alias, at: epochNow() });
					return null;
				}, ctx),
		};
	});
}
