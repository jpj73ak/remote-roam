// The access state's storage: one row per access thing, rewritten wholesale at each change (the tally's store
// pattern). Server code of this plugin only: it checks no caller — the kind's ticks decide who reaches its members.

import {
	eq,
	type FacetHost,
	int,
	json,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	queries,
	query,
	str,
} from "@earendil-works/pi-roam/v1";
import { AccessId, Peers, Status, StatusFields } from "./contract.ts";
import { roamPlugin } from "./plugin.ts";

/** Every access thing's state, its named query and every write. */
export const AccessStore = roamPlugin.local("state-store", {
	version: 1,
	params: {},
	members: {
		/** Access `access`'s row; none until the first refresh. */
		rows: queries(Status, { one: obj({ access: AccessId }) }),
		/** Replaces the row with `status` (making one if there is none); answers nothing. */
		put: method(obj({ access: AccessId, status: Status }), nul()),
		/** Removes an access thing's row. Safe to repeat. */
		clear: method(obj({ access: AccessId })),
	},
});

/** One row per access thing: the whole state, rewritten at each change. */
const Rows = roamPlugin.table("state", {
	version: 1,
	columns: {
		access: AccessId,
		hostname: StatusFields.hostname,
		tailnet: StatusFields.tailnet,
		url: StatusFields.url,
		serveOn: StatusFields.serveOn,
		funnelOn: StatusFields.funnelOn,
		// Columns take opt(...), not the state's union of `null`.
		funnelExpiresAt: opt(int()),
		publicHost: StatusFields.publicHost,
		updatedAt: StatusFields.updatedAt,
		lastError: opt(str()),
		/** The snapshot's peers, as one JSON column. */
		peers: json(Peers, { version: 1 }),
	},
	key: ["access"],
});

/** Serves `AccessStore` on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AccessStore, (_params, self) => {
		const rows = self.table(Rows);
		return {
			rows: self.queries(
				rows,
				// The state as the row keeps it: every member but the key.
				{
					map: ({
						hostname,
						tailnet,
						url,
						serveOn,
						funnelOn,
						funnelExpiresAt,
						peers,
						publicHost,
						updatedAt,
						lastError,
					}) => ({
						hostname,
						tailnet,
						url,
						serveOn,
						funnelOn,
						funnelExpiresAt: funnelExpiresAt ?? null,
						peers,
						publicHost,
						updatedAt,
						lastError: lastError ?? null,
					}),
					reads: [
						"hostname",
						"tailnet",
						"url",
						"serveOn",
						"funnelOn",
						"funnelExpiresAt",
						"peers",
						"publicHost",
						"updatedAt",
						"lastError",
					],
				},
				// The key: typed by its column, so only an AccessId passes (keys and conditions are checked by brand).
				{ one: ({ access }: { access: AccessId }) => query(Rows).where((row) => eq(row.access, access)) },
			),
			put: ({ access, status }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { access });
					// Columns take the key absent for none, not `null`; the key column itself never changes, and the
					// NetBird and control-server parts live in no row.
					const { funnelExpiresAt, lastError, netbird: _netbird, control: _control, ...rest } = status;
					const withoutKey = {
						...rest,
						...(funnelExpiresAt === null ? {} : { funnelExpiresAt }),
						...(lastError === null ? {} : { lastError }),
					};
					if (row === undefined) tx.put(rows, { access, ...withoutKey });
					else tx.update(rows, { access }, withoutKey);
					return null;
				}, ctx),
			clear: ({ access }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(rows, { access });
					return null;
				}, ctx),
		};
	});
}
