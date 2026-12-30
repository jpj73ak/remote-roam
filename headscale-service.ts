// The Headscale part of the access state: checking the control server, listing devices, removing and approving
// them, minting and deleting join keys, and saving or forgetting the API key. The HTTP client and its private
// config file live in `headscale.ts`; the server's methods and the worker tools call these helpers.

import { type Ctx, epochOf, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { HeadscaleDeviceData, HeadscaleKeyAnswerData, HeadscaleStatusData } from "./contract.ts";
import {
	clearHeadscaleConfig,
	type HeadscaleDevice,
	headscaleApi,
	readHeadscaleConfig,
	writeHeadscaleConfig,
} from "./headscale.ts";
import { LedgerStore } from "./ledger.ts";
import { readTailscaleControl } from "./tailscale.ts";
import { originOnly, plainFailure } from "./util.ts";

/** The Headscale part with nothing configured: `unset`, no URL, no counts. */
const EMPTY_HEADSCALE: HeadscaleStatusData = {
	state: "unset",
	url: "",
	error: "",
	devices: 0,
	approvalOn: false,
	httpsEnabled: false,
};

/** The Headscale client for the saved configuration; a plain-English refusal when none is set. */
function headscaleClient(): {
	readonly config: { readonly url: string; readonly token: string };
	readonly api: ReturnType<typeof headscaleApi>;
} {
	const config = readHeadscaleConfig();
	if (config === undefined) {
		throw new Error("Headscale is not set up: add its API key first.");
	}
	return { config, api: headscaleApi(config) };
}

/**
 * One Headscale API round trip: fetches the devices and settings in parallel and answers the fresh state part
 * together with the mapped devices list (empty when unset or unreachable) — never a thrown fetch error: an
 * unreachable server or a refused key comes back as `unreachable` with headscale.ts's own plain sentence naming it.
 */
export async function headscaleSnapshotNow(): Promise<{
	readonly part: HeadscaleStatusData;
	readonly list: HeadscaleDeviceData[];
}> {
	const config = readHeadscaleConfig();
	if (config === undefined) return { part: { ...EMPTY_HEADSCALE }, list: [] };
	const url = originOnly(config.url);
	try {
		const api = headscaleApi(config);
		const [devices, settings] = await Promise.all([api.devices(), api.settings()]);
		return {
			part: {
				state: "ready",
				url,
				error: "",
				devices: devices.length,
				approvalOn: settings.devicesApprovalOn,
				httpsEnabled: settings.httpsEnabled,
			},
			list: devices.map((device) => ({ ...device })),
		};
	} catch (error) {
		return {
			part: {
				state: "unreachable",
				url,
				error: plainFailure(error),
				devices: 0,
				approvalOn: false,
				httpsEnabled: false,
			},
			list: [],
		};
	}
}

/**
 * Calls the Headscale API now and answers the fresh state part — never a thrown fetch error: an unreachable server
 * or a refused key comes back as `unreachable` with headscale.ts's own plain sentence naming it.
 */
export async function headscaleCheckNow(): Promise<HeadscaleStatusData> {
	return (await headscaleSnapshotNow()).part;
}

/** The Headscale network's devices (a fresh call; a plain error when not set up or unreachable). */
export async function headscaleDevicesNow(): Promise<HeadscaleDeviceData[]> {
	const { api } = headscaleClient();
	return (await api.devices()).map((device) => ({ ...device }));
}

/**
 * One Headscale device by its id, or by a name that matches exactly one device: a name matching none or several is
 * a plain error naming it.
 */
async function headscaleDeviceTarget(api: ReturnType<typeof headscaleApi>, asked: string): Promise<HeadscaleDevice> {
	const devices = await api.devices();
	const wanted = asked.trim();
	const byId = devices.find((device) => device.id === wanted);
	if (byId !== undefined) return byId;
	const low = wanted.toLowerCase();
	const matches = devices.filter(
		(device) => device.name.toLowerCase() === low || device.name.toLowerCase().split(".")[0] === low,
	);
	if (matches.length === 0) {
		throw new Error(`No Headscale device matches "${wanted}": name its id instead (headscaleDevices lists them).`);
	}
	if (matches.length > 1) {
		throw new Error(
			`"${wanted}" matches ${matches.length} Headscale devices: name one by its id instead (headscaleDevices lists them).`,
		);
	}
	return matches[0];
}

/** Removes one Headscale device. A device already gone is the answer the caller wanted. */
export async function headscaleRemoveDeviceNow(device: string): Promise<null> {
	const { api } = headscaleClient();
	const target = await headscaleDeviceTarget(api, device);
	await api.removeDevice(target.id);
	return null;
}

/** Approves or unapproves one Headscale device. */
export async function headscaleAuthorizeDeviceNow(device: string, authorized: boolean): Promise<null> {
	const { api } = headscaleClient();
	const target = await headscaleDeviceTarget(api, device);
	await api.authorizeDevice(target.id, authorized);
	return null;
}

/** Saves the Headscale API key for this Pi's Headscale server (its URL from the tailscale client's own prefs). */
export async function headscaleConfigureNow(input: { readonly token: string }): Promise<HeadscaleStatusData> {
	const control = await readTailscaleControl();
	if (control.server !== "headscale") {
		throw new Error("This Pi's tailscale client is not joined to Headscale: there is nothing to set up.");
	}
	writeHeadscaleConfig({ url: control.url, token: input.token.trim() });
	return await headscaleCheckNow();
}

/** Forgets the Headscale configuration (the API key with it). */
export function headscaleClearNow(): HeadscaleStatusData {
	clearHeadscaleConfig();
	return { ...EMPTY_HEADSCALE };
}

/**
 * Mints a one-off Headscale join key (auth key, preapproved) described `Pi — <intendedFor>` (`days` to live, 7 by
 * default — Headscale's own range is 1 to 90). The ledger keeps the key's id — never its plain text or the API key.
 */
export async function headscaleJoinKeyNow(
	input: { readonly intendedFor: string; readonly days?: number },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<HeadscaleKeyAnswerData> {
	const { config, api } = headscaleClient();
	const named = input.intendedFor.trim();
	if (named === "") throw new Error("Say who the join key is for (e.g. Guest).");
	// Headscale's key description is at most 50 characters.
	const label = `Pi — ${named}`.slice(0, 50);
	const minted = await api.createKey({
		description: label,
		expiresInDays: input.days ?? 7,
		preauthorized: true,
	});
	const origin = originOnly(config.url);
	const ledger = await ctx.get(LedgerStore, {});
	const link = await ledger.log(
		{
			link: {
				purpose: "headscale-key",
				person: null,
				intendedFor: label,
				channel: "headscale",
				origin,
				expiresAt: epochOf(minted.expiresAt),
				headscaleKey: minted.id,
			},
		},
		ctx,
	);
	return {
		link,
		label,
		key: minted.plainKey,
		command: `tailscale up --login-server ${origin} --authkey ${minted.plainKey}`,
		url: origin,
		expiresAt: epochOf(minted.expiresAt),
	};
}
