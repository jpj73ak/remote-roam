// The access thing on the page: the panel — this Pi's tailnet address, Serve and Funnel, the peers with their path
// kinds, and a login (or invite) link with its QR code. Configuration: one in Pi, shown on the Settings face.

import {
	Button,
	Card,
	Chip,
	CopyButton,
	Heading,
	KeyValue,
	Separator,
	Stack,
	Text,
} from "@earendil-works/elanor-react";
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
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

// --- The panel's own bits of design ----------------------------------------

const SURFACE: CSSProperties = {
	borderRadius: 10,
	border: "1px solid rgba(140, 140, 140, 0.28)",
	padding: "10px 12px",
};

const MONO: CSSProperties = { fontFamily: "ui-monospace, monospace", fontSize: "12.5px" };

const MUTED: CSSProperties = { opacity: 0.7, fontSize: "12.5px" };

function Row({ gap = 10, between = false, style, children }: { gap?: number; between?: boolean; style?: CSSProperties; children: ReactNode }) {
	return (
		<div
			style={{
				display: "flex",
				flexDirection: "row",
				alignItems: "center",
				flexWrap: "wrap",
				gap,
				width: between ? "100%" : undefined,
				justifyContent: between ? "space-between" : undefined,
				...style,
			}}
		>
			{children}
		</div>
	);
}

/** A byte count as words (`1.2 MB`). */
function bytesOf(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
	if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
	return `${n} B`;
}

/** A state chip: `on` reads positive (or cautionary for the funnel), `off` neutral. */
function StateChip({ on, label, caution = false }: { on: boolean; label: string; caution?: boolean }) {
	return (
		<Chip.Root variant="soft" semantic={on ? (caution ? "warning" : "positive") : "neutral"} data-chip={label}>
			<Chip.Label>{label}</Chip.Label>
		</Chip.Root>
	);
}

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

/** One tailnet peer: online dot, name, OS, its path as a chip, and its traffic. */
function PeerRow({ peer }: { readonly peer: StatusData["peers"][number] }) {
	const how = peer.online ? (peer.direct ? "direct" : peer.relay !== "" ? `relay ${peer.relay}` : "relay") : "offline";
	const seen = peer.online ? "" : peer.lastSeen === "" ? "" : ` · ${peer.lastSeen.slice(0, 10)}`;
	return (
		<Row gap={10} data-peer={peer.name} style={SURFACE}>
			<span
				aria-hidden
				style={{
					width: 8,
					height: 8,
					borderRadius: "50%",
					flex: "0 0 auto",
					background: peer.online ? "var(--elanor-color-semantic-positive, #2e9e5b)" : "rgba(140,140,140,0.55)",
				}}
			/>
			<strong style={{ fontSize: "13.5px" }}>{peer.name}</strong>
			<span style={MUTED}>{peer.os || "unknown"}</span>
			<Chip.Root variant="outline" semantic={how === "direct" ? "positive" : "neutral"} density="compact">
				<Chip.Label>{how}</Chip.Label>
			</Chip.Root>
			<span style={{ ...MUTED, marginLeft: "auto", ...MONO }}>
				↓{bytesOf(peer.rx)} · ↑{bytesOf(peer.tx)}{seen}
			</span>
		</Row>
	);
}

/** A made link's display: its URL with a copy button, and the QR on white. */
function LinkShow({ answer }: { readonly answer: LinkData | RecoveryData }) {
	return (
		<Stack gap="small" data-tailscale-qr>
			<Row gap={8} between>
				<code style={{ ...MONO, ...SURFACE, padding: "6px 10px", flex: "1 1 240px", minWidth: 0, overflowWrap: "anywhere" }}>
					{answer.url}
				</code>
				<CopyButton value={answer.url} aria-label="Copy link" />
			</Row>
			<span
				data-tailscale-qr-svg
				style={{ background: "#fff", padding: 10, borderRadius: 10, alignSelf: "flex-start", lineHeight: 0 }}
				dangerouslySetInnerHTML={{ __html: answer.svg }}
			/>
		</Stack>
	);
}

/** The access panel: the address, Serve and Funnel, the peers, the links' QR codes, and the owner's recovery. */
function AccessScreen({ held }: ThingViewProps<typeof AccessKind, typeof ACCESS_READ>) {
	const { t } = useMessages(messages);
	const status = held.data as StatusData;
	const control = held.can.control;
	const action = useAction(held);
	const link = useAction(held);
	const [login, setLogin] = useState<LinkData | undefined>(undefined);
	const [inviteUrl, setInviteUrl] = useState("");
	const known = status.hostname !== "";
	const closesAt =
		status.funnelExpiresAt === null
			? ""
			: new Date(status.funnelExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	return (
		<Card padded data-tailscale-panel>
			<Stack gap="normal">
				<Row between>
					<Heading level={2} size={4}>{t("kindTitle")}</Heading>
					<Row gap={6}>
						<StateChip on={status.serveOn} label={status.serveOn ? t("chipServeOn") : t("chipServeOff")} />
						<StateChip
							on={status.funnelOn}
							caution
							label={status.funnelOn ? `${t("chipFunnelOn")}${closesAt === "" ? "" : ` · ${closesAt}`}` : t("chipFunnelOff")}
						/>
					</Row>
				</Row>
				{!known ? (
					<Text>
						{t("asking")}
						{status.lastError !== null ? ` — ${status.lastError}` : ""}
					</Text>
				) : (
					<>
						<KeyValue.Grid>
							<KeyValue.Key>{t("url")}</KeyValue.Key>
							<KeyValue.Value>
								<Row gap={8}>
									<code style={MONO}>{status.url !== "" ? status.url : `https://${status.hostname}`}</code>
									{status.url !== "" && <CopyButton value={status.url} aria-label="Copy address" />}
									{status.url === "" && <span style={MUTED}>({t("serveOff")})</span>}
								</Row>
							</KeyValue.Value>
							<KeyValue.Key>{t("hostname")}</KeyValue.Key>
							<KeyValue.Value><code style={MONO}>{status.hostname}</code></KeyValue.Value>
							<KeyValue.Key>{t("tailnet")}</KeyValue.Key>
							<KeyValue.Value><code style={MONO}>{status.tailnet}</code></KeyValue.Value>
							{status.publicHost !== "" && (
								<>
									<KeyValue.Key>{t("publicHost")}</KeyValue.Key>
									<KeyValue.Value><code style={MONO}>{status.publicHost}</code></KeyValue.Value>
								</>
							)}
						</KeyValue.Grid>
						{status.updatedAt > 0 && (
							<Text style={MUTED}>{t("updatedAt")}: {agoOf(Date.now() - status.updatedAt)}</Text>
						)}
						{control !== undefined && (
							<Row gap={8}>
								<Button
									hierarchy="secondary"
									pending={action.pending}
									onClick={() => void action.run((ctx) => control.refresh({}, ctx))}
								>
									{t("refresh")}
								</Button>
								{status.serveOn ? (
									<Button hierarchy="secondary" pending={action.pending} onClick={() => void action.run((ctx) => control.serveStop({}, ctx))}>
										{t("serveOff")}
									</Button>
								) : (
									<Button hierarchy="secondary" pending={action.pending} onClick={() => void action.run((ctx) => control.serveStart({}, ctx))}>
										{t("serveOn")}
									</Button>
								)}
								{status.funnelOn ? (
									<Button hierarchy="secondary" pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStop({}, ctx))}>
										{t("funnelOff")}
									</Button>
								) : (
									<>
										<Button hierarchy="secondary" pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStart({ duration: "1h" }, ctx))}>
											{t("funnelOn")}
										</Button>
										<Button hierarchy="secondary" pending={action.pending} onClick={() => void action.run((ctx) => control.funnelStart({ duration: "8h" }, ctx))}>
											{t("funnelOnLong")}
										</Button>
									</>
								)}
							</Row>
						)}
						{status.lastError !== null && <Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>{t("lastError")}: {status.lastError}</Text>}
						{control !== undefined && (
							<>
								<Separator />
								<Heading level={3} size={5}>{t("linksTitle")}</Heading>
								<Row gap={8}>
									<Button
										hierarchy="secondary"
										pending={link.pending}
										onClick={async () => {
											const answer = await link.run((ctx) => control.loginLink({}, ctx));
											if (answer.kind === "done") setLogin(answer.value);
										}}
									>
										{t("loginLink")}
									</Button>
								</Row>
								<Row gap={8}>
									<input
										value={inviteUrl}
										onChange={(event) => setInviteUrl(event.target.value)}
										placeholder={t("invitePlaceholder")}
										style={{ ...SURFACE, ...MONO, flex: "1 1 240px", minWidth: 0 }}
									/>
									<Button
										hierarchy="secondary"
										pending={link.pending}
										disabled={inviteUrl.trim() === ""}
										onClick={async () => {
											const answer = await link.run((ctx) => control.inviteLink({ url: inviteUrl.trim() }, ctx));
											if (answer.kind === "done") setLogin(answer.value);
										}}
									>
										{t("inviteLink")}
									</Button>
								</Row>
								{login !== undefined && <LinkShow answer={login} />}
							</>
						)}

					</>
				)}
				<Separator />
				<RecoverySection />
				<Separator />
				<Row between>
					<Heading level={3} size={5}>{t("peers")}</Heading>
							<span style={MUTED}>{status.peers.length}</span>
						</Row>
						{status.peers.length === 0 ? (
							<Text style={MUTED}>{t("none")}</Text>
						) : (
							<Stack gap="small">
								{status.peers.map((peer) => (
									<PeerRow key={peer.id} peer={peer} />
								))}
							</Stack>
						)}				{known && <ErrorLine text={action.error ?? link.error} />}
			</Stack>
		</Card>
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
	const [removing, setRemoving] = useState(false);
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
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	};
	const chosen = people.find((row) => row.person === person);
	// Removing a person is Pi Roam's own owner act (`AllPeople.removePerson`): one commit takes their row, every
	// role row and group membership naming them, revokes the invite links they made, and the sign-in plugin's
	// removed-persons step ends their sign-ins and closes their links. Owners are never removable; the button
	// asks twice before it calls.
	const remove = async () => {
		if (person === "") return;
		setError(null);
		try {
			await (ready.plain as unknown as {
				removePerson: (input: { person: string }, ctx: typeof BACKGROUND_CONTEXT) => Promise<unknown>;
			}).removePerson({ person }, BACKGROUND_CONTEXT);
			setPerson("");
			setMade(undefined);
			await load(ready);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRemoving(false);
		}
	};
	const removable = chosen !== undefined && !chosen.owner;
	return (
		<Stack gap="small" data-tailscale-recovery>
			<Row between>
				<Heading level={3} size={5}>{t("recoveryTitle")}</Heading>
				<Chip.Root variant="outline" density="compact"><Chip.Label>{t("recoveryOwnerOnly")}</Chip.Label></Chip.Root>
			</Row>
			<Text style={MUTED}>{t("recoveryLine")}</Text>
			<Row gap={8}>
				<select
					value={person}
					onChange={(event) => {
						setPerson(event.target.value);
						setMade(undefined);
						setRemoving(false);
					}}
					style={{ ...SURFACE, flex: "1 1 200px", minWidth: 0 }}
				>
					{people.map((row) => (
						<option key={row.person} value={row.person}>{row.name}</option>
					))}
				</select>
				<Button pending={false} disabled={person === ""} onClick={() => void make()}>{t("recoveryMake")}</Button>
				{removable && (
					<Button
						semantic="negative"
						pending={removing}
						onClick={() => (removing ? void remove() : setRemoving(true))}
					>
						{removing ? t("recoveryRemoveSure").replace("{name}", chosen?.name ?? "") : t("recoveryRemove")}
					</Button>
				)}
			</Row>
			{removing && <Text style={MUTED}>{t("recoveryRemoveLine")}</Text>}
			{made !== undefined && (
				<Stack gap="small" data-tailscale-recovery-link>
					<Text>{t("recoveryFor").replace("{name}", chosen?.name ?? "")}</Text>
					<LinkShow answer={made} />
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
