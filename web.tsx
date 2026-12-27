// The access thing on the page: the panel — this Pi's tailnet address, Serve and Funnel, the peers with their path
// kinds, and a login (or invite) link with its QR code. Configuration: one in Pi, shown on the Settings face.

import { Button, Stack, Text } from "@earendil-works/elanor-react";
import { useCallback, useEffect, useState } from "react";
import { BACKGROUND_CONTEXT, defineFacet, PI_WORKSPACE, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	LanIcon,
	type ThingViewProps,
	thingPage,
	useAction,
	useHeld,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { ShareParts, type SharePartProps } from "@earendil-works/pi-roam/v1/web/things";
import {
	AccessKind,
	AccessView,
	type LinkData,
	type PersonRowData,
	type RecoveryData,
	SignInRecovery,
	type StatusData,
} from "./contract.ts";
import { messages } from "./messages.ts";

/** What the view reads: the whole state. */
export const ACCESS_READ = [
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
] as const;

export default defineFacet((_host, self) => {
	thingPage(self, AccessKind, {
		title: messages.message("kindTitle"),
		icon: LanIcon,
		// One in Pi, shaping how this Pi is reached: on the Settings face, not in "+ New".
		configuration: true,
		views: [{ id: AccessView, title: messages.message("view"), area: "main", component: AccessScreen, read: ACCESS_READ }],
	});
	// The guest funnel, right in the Share dialog where a guest's link is made.
	self.contribute(ShareParts, [{ slot: "share", part: "guest-funnel", order: 100, component: GuestFunnelPart }]);
	self.contribute(Translations, messages.translations);
});

/** What the funnel part reads of the access thing. */
const FUNNEL_READ = ["funnelOn", "funnelExpiresAt"] as const;

/** The guest funnel atop a Share: its state, and buttons to open it for a guest's visit, or close it now. */
function GuestFunnelPart(_props: SharePartProps) {
	const { t } = useMessages(messages);
	const list = useThings(PI_WORKSPACE, { kind: AccessKind.name });
	const row = list.kind === "ready" ? list.rows.find((candidate) => candidate.kind === AccessKind.name && !candidate.hidden) : undefined;
	const hold = useThing(AccessKind, PI_WORKSPACE, row?.thing, FUNNEL_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const control = held?.can.control;
	const action = useAction(held);
	if (row === undefined || held === undefined || control === undefined) return null;
	const open = held.data.funnelOn === true;
	const closes = held.data.funnelExpiresAt ?? null;
	const closesAt = closes === null ? "" : new Date(closes).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	const run = (duration?: string) => () =>
		void action.run((ctx) => (duration === undefined ? control.funnelStop({}, ctx) : control.funnelStart({ duration }, ctx)));
	return (
		<Stack gap="small" data-share-part="guest-funnel">
			<Text kind="title">{t("funnelTitle")}</Text>
			<Text>
				{t("funnelLine")}{" "}
				{open ? (closesAt === "" ? t("funnelOpen") : `${t("funnelOpen")}, ${t("funnelUntil")} ${closesAt}`) : t("funnelClosed")}
			</Text>
			<Stack gap="small" direction="row">
				<Button pending={action.pending} disabled={action.pending} onClick={run("15m")}>{t("funnel15m")}</Button>
				<Button pending={action.pending} disabled={action.pending} onClick={run("1h")}>{t("funnel1h")}</Button>
				<Button pending={action.pending} disabled={action.pending} onClick={run("8h")}>{t("funnel8h")}</Button>
				<Button pending={action.pending} disabled={action.pending} onClick={run("24h")}>{t("funnel24h")}</Button>
				{open && (
					<Button pending={action.pending} disabled={action.pending} onClick={run()}>{t("funnelOff")}</Button>
				)}
			</Stack>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

/**
 * The owner's recovery section: a sign-in link for an existing person's row, when every browser they signed in with
 * is gone. The remote's admission is owner-only, so a non-owner's hold never becomes ready and this draws nothing.
 */
function RecoverySection() {
	const { t } = useMessages(messages);
	const hold = useHeld(SignInRecovery, {}, []);
	const ready = hold.kind === "ready" ? hold.held : undefined;
	const [people, setPeople] = useState<readonly PersonRowData[]>([]);
	const [person, setPerson] = useState<string>("");
	const [made, setMade] = useState<RecoveryData | undefined>(undefined);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const load = useCallback(async (target: NonNullable<typeof ready>) => {
		setError(null);
		try {
			const rows = (await target.plain.listPeople({}, BACKGROUND_CONTEXT)) as readonly PersonRowData[];
			setPeople(rows);
			setPerson((current) => (rows.some((row) => row.person === current) ? current : (rows[0]?.person ?? "")));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, []);
	useEffect(() => {
		if (ready !== undefined) void load(ready);
	}, [ready, load]);
	if (ready === undefined) return null;
	const make = async () => {
		if (person === "") return;
		setError(null);
		try {
			const answer = (await ready.plain.makeLink({ person, origin: window.location.origin }, BACKGROUND_CONTEXT)) as RecoveryData;
			setMade(answer);
			setCopied(false);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	};
	const chosen = people.find((row) => row.person === person);
	return (
		<Stack gap="small" data-tailscale-recovery>
			<Text kind="title">{t("recoveryTitle")}</Text>
			<Text>{t("recoveryLine")}</Text>
			<Stack gap="small" direction="row">
				<select
					value={person}
					onChange={(event) => {
						setPerson(event.target.value);
						setMade(undefined);
					}}
					style={{ flex: 1 }}
				>
					{people.map((row) => (
						<option key={row.person} value={row.person}>{row.name}</option>
					))}
				</select>
				<Button pending={false} disabled={person === ""} onClick={() => void make()}>{t("recoveryMake")}</Button>
			</Stack>
			{made !== undefined && (
				<Stack gap="small" data-tailscale-recovery-link>
					<Text>{t("recoveryFor").replace("{name}", chosen?.name ?? "")}</Text>
					<Text data-tailscale-recovery-url>{made.url}</Text>
					<Stack gap="small" direction="row">
						<Button
							pending={false}
							onClick={() =>
								void navigator.clipboard
									.writeText(made.url)
									.then(() => setCopied(true))
									.catch(() => {})
							}
						>
							{copied ? t("recoveryCopied") : t("recoveryCopy")}
						</Button>
					</Stack>
					<span
						data-tailscale-recovery-qr
						style={{ background: "#fff", padding: 8, borderRadius: 8, alignSelf: "flex-start" }}
						dangerouslySetInnerHTML={{ __html: made.svg }}
					/>
				</Stack>
			)}
			<ErrorLine text={error} />
		</Stack>
	);
}

/** How long ago the snapshot was taken, as words. */
function agoOf(ms: number): string {
	if (ms <= 0) return "";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} d ago`;
}

/** A peer's line. */
function PeerRow({ peer }: { readonly peer: StatusData["peers"][number] }) {
	const how = peer.online ? (peer.direct ? "direct" : peer.relay !== "" ? `relay ${peer.relay}` : "relay") : "";
	const seen = peer.online ? "online" : peer.lastSeen === "" ? "offline" : `seen ${peer.lastSeen.slice(0, 10)}`;
	return (
		<Text data-peer={peer.name}>
			{peer.name} · {peer.os || "unknown"} · {peer.online ? "●" : "○"} {seen}
			{how !== "" ? ` · ${how}` : ""}
		</Text>
	);
}

/** The access panel: the address, Serve and Funnel, the peers, and the links' QR codes. */
function AccessScreen({ held }: ThingViewProps<typeof AccessKind, typeof ACCESS_READ>) {
	const { t } = useMessages(messages);
	const status = held.data as StatusData;
	const control = held.can.control;
	const action = useAction(held);
	const link = useAction(held);
	const [login, setLogin] = useState<LinkData | undefined>(undefined);
	const [inviteUrl, setInviteUrl] = useState("");
	return (
		<Stack gap="small" data-tailscale-panel>
			<Text kind="title">{t("kindTitle")}</Text>
			{status.hostname === "" ? (
				<Text>Asking tailscale… {status.lastError !== null ? `— ${status.lastError}` : ""}</Text>
			) : (
				<>
					<Text data-tailscale-url>
						{status.url !== "" ? status.url : `https://${status.hostname} (Serve off)`}
					</Text>
					<Text>
						{t("serve")}: {status.serveOn ? "on" : "off"} · {t("funnel")}:{" "}
						{status.funnelOn ? `on${status.funnelExpiresAt !== null ? `, closes ${new Date(status.funnelExpiresAt).toLocaleTimeString()}` : ""}` : "off"}
					</Text>
					{status.publicHost !== "" && <Text>{t("publicHost")}: {status.publicHost}</Text>}
					{status.lastError !== null && <Text>{t("lastError")}: {status.lastError}</Text>}
					{status.updatedAt > 0 && <Text>{t("updatedAt")}: {agoOf(Date.now() - status.updatedAt)}</Text>}
					{control !== undefined && (
						<Stack gap="small" direction="row">
							<Button
								pending={action.pending}
								onClick={() => void action.run((ctx) => control.refresh({}, ctx))}
							>
								{t("refresh")}
							</Button>
							{status.serveOn ? (
								<Button pending={action.pending} onClick={() => void action.run((ctx) => control.serveStop({}, ctx))}>
									{t("serveOff")}
								</Button>
							) : (
								<Button pending={action.pending} onClick={() => void action.run((ctx) => control.serveStart({}, ctx))}>
									{t("serveOn")}
								</Button>
							)}
							{status.funnelOn ? (
								<Button pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStop({}, ctx))}>
									{t("funnelOff")}
								</Button>
							) : (
								<>
									<Button pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStart({ duration: "1h" }, ctx))}>
										{t("funnelOn")}
									</Button>
									<Button pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStart({ duration: "8h" }, ctx))}>
										{t("funnelOnLong")}
									</Button>
								</>
							)}
						</Stack>
					)}
					{control !== undefined && (
						<Stack gap="small">
							<Button
								pending={link.pending}
								onClick={async () => {
									const answer = await link.run((ctx) => control.loginLink({}, ctx));
									if (answer.kind === "done") setLogin(answer.value);
								}}
							>
								{t("loginLink")}
							</Button>
							<Text>{t("inviteLink")}</Text>
							<input
								value={inviteUrl}
								onChange={(event) => setInviteUrl(event.target.value)}
								placeholder="https://…invite link…"
								style={{ width: "100%" }}
							/>
							<Button
								pending={link.pending}
								disabled={inviteUrl.trim() === ""}
								onClick={async () => {
									const answer = await link.run((ctx) => control.inviteLink({ url: inviteUrl.trim() }, ctx));
									if (answer.kind === "done") setLogin(answer.value);
								}}
							>
								{t("inviteLink")}
							</Button>
							{login !== undefined && (
								<Stack gap="small" data-tailscale-qr>
									<Text>{login.url}</Text>
									<span
										data-tailscale-qr-svg
										style={{ background: "#fff", padding: 8, borderRadius: 8, alignSelf: "flex-start" }}
										dangerouslySetInnerHTML={{ __html: login.svg }}
									/>
								</Stack>
							)}
						</Stack>
					)}
					<Text kind="title">{t("peers")}</Text>
					{status.peers.length === 0 ? (
						<Text>{t("none")}</Text>
					) : (
						<Stack gap="small">
							{status.peers.map((peer) => (
								<PeerRow key={peer.id} peer={peer} />
							))}
						</Stack>
					)}
					<ErrorLine text={action.error ?? link.error} />
				</>
			)}
			<RecoverySection />
		</Stack>
	);
}
