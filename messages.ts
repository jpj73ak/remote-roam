// The texts people read: the kind's and view's titles, the ticks' labels, the panel's words.

import { roamPlugin } from "./plugin.ts";

export const messages = roamPlugin.messages({
	en: {
		kindTitle: "Tailscale access",
		view: "Status",
		tickRead: "Read",
		tickControl: "Control",
		// The view.
		hostname: "MagicDNS name",
		tailnet: "Tailnet",
		url: "Address",
		serve: "Serve (tailnet)",
		funnel: "Funnel (public)",
		funnelUntil: "Funnel closes",
		publicHost: "Public address",
		peers: "Tailnet peers",
		updatedAt: "Checked",
		none: "None",
		direct: "direct",
		relay: "relay",
		online: "online",
		offline: "offline",
		// The panel's chips and sections.
		chipServeOn: "Serve on",
		chipServeOff: "Serve off",
		chipFunnelOn: "Funnel on",
		chipFunnelOff: "Funnel off",
		asking: "Asking tailscale…",
		linksTitle: "Links & QR",
		invitePlaceholder: "https://…invite link…",
		refresh: "Refresh",
		serveOn: "Serve on",
		serveOff: "Serve off",
		funnelOn: "Funnel 1 h",
		funnelOnLong: "Funnel 8 h",
		funnelOff: "Funnel off",
		loginLink: "Login link & QR",
		inviteLink: "Invite link & QR",
		lastError: "Last problem",
		// The Share dialog's guest funnel.
		funnelTitle: "Tailscale guests",
		funnelLine: "Guest funnel:",
		funnelOpen: "open",
		funnelClosed: "closed",
		funnel15m: "15 min",
		funnel1h: "1 h",
		funnel8h: "8 h",
		funnel24h: "24 h",
		// The owner's recovery section.
		recoveryTitle: "Recovery sign-in link",
		recoveryOwnerOnly: "Owner only",
		recoveryLine:
			"Locked out of every signed-in browser? Make a one-time sign-in link for an existing person's account — it lasts 10 minutes, signs in as their roles, and replaces their previous unused link.",
		recoveryMake: "Make link",
		recoveryRemove: "Remove person…",
		recoveryRemoveSure: "Really remove {name}?",
		recoveryRemoveLine:
			"Removing takes their account away everywhere: every role and group membership naming them goes, their sign-ins end, and the invite links they made are revoked. This cannot be undone.",
		recoveryFor: "One-time sign-in link for {name}:",
	},
});
