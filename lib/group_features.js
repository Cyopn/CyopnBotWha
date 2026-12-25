const SETTINGS_TTL_MS = 5000;

const createGroupFeatures = ({ getGroupSettings, getGroupSubject, getParticipantIdentity }) => {
    const recentMessages = new Map();
    const settingsCache = new Map();
    const groupAdminCache = new Map();
    let lastCleanupAt = 0;

    const getFeatureSettings = async (groupId) => {
        const now = Date.now();
        const cached = settingsCache.get(groupId);
        if (cached && cached.expiresAt > now) return cached.settings;

        const stored = await getGroupSettings(groupId);
        const settings = {
            welcomeEnabled: stored.welcomeEnabled === true,
            welcomeMessage: typeof stored.welcomeMessage === "string"
                ? stored.welcomeMessage
                : "¡Bienvenido/a {name} a {group}!",
            goodbyeEnabled: stored.goodbyeEnabled === true,
            goodbyeMessage: typeof stored.goodbyeMessage === "string"
                ? stored.goodbyeMessage
                : "{name} salió del grupo {group}.",
            antiSpamEnabled: stored.antiSpamEnabled === true,
            antiSpamLimit: Number.isInteger(Number(stored.antiSpamLimit))
                ? Math.min(30, Math.max(3, Number(stored.antiSpamLimit)))
                : 5,
            antiSpamWindowSeconds: Number.isInteger(Number(stored.antiSpamWindowSeconds))
                ? Math.min(120, Math.max(5, Number(stored.antiSpamWindowSeconds)))
                : 10,
            antiSpamAction: stored.antiSpamAction === "delete" ? "delete" : "warn",
        };
        settingsCache.set(groupId, { settings, expiresAt: now + SETTINGS_TTL_MS });
        return settings;
    };

    const clearGroupFeatureSettings = (groupId) => settingsCache.delete(String(groupId));
    const isAdmin = (participant) =>
        participant?.admin === "admin" ||
        participant?.admin === "superadmin" ||
        participant?.admin === true;

    const getGroupAdminIdentities = async (sock, groupJid) => {
        const groupId = groupJid.split("@")[0];
        const cached = groupAdminCache.get(groupId);
        if (cached && cached.expiresAt > Date.now()) return cached.identities;
        if (typeof sock.groupMetadata !== "function") return undefined;
        try {
            const metadata = await sock.groupMetadata(groupJid);
            const identities = new Set();
            for (const participant of metadata.participants || []) {
                if (!isAdmin(participant)) continue;
                const identity = getParticipantIdentity(participant);
                if (identity.id) identities.add(identity.id);
                if (identity.lid) identities.add(identity.lid);
            }
            groupAdminCache.set(groupId, { identities, expiresAt: Date.now() + 30 * 1000 });
            return identities;
        } catch (error) {
            console.error(`No se pudieron verificar administradores del grupo ${groupId}:`, error);
            return undefined;
        }
    };

    const renderTemplate = (template, name, groupName) =>
        template
            .replace(/\{name\}/gi, name || "alguien")
            .replace(/\{group\}/gi, groupName || "el grupo");

    const handleGroupParticipants = async (sock, update) => {
        const groupJid = String(update?.id || "");
        if (!groupJid.endsWith("@g.us")) return;

        const groupId = groupJid.split("@")[0];
        groupAdminCache.delete(groupId);
        if (!["add", "remove"].includes(update?.action)) return;
        const settings = await getFeatureSettings(groupId);
        const welcome = update.action === "add" && settings.welcomeEnabled;
        const goodbye = update.action === "remove" && settings.goodbyeEnabled;
        if (!welcome && !goodbye) return;

        const template = welcome ? settings.welcomeMessage : settings.goodbyeMessage;
        const groupName = await getGroupSubject(groupJid);
        const participants = (update.participants || []).map((participant) => {
            const identity = typeof participant === "string" ? { id: participant, name: "" } : participant || {};
            const jid = String(identity.phoneNumber || identity.id || "");
            const name = String(identity.notify || identity.name || jid.split("@")[0] || "alguien");
            return { jid, name };
        });
        if (!participants.length) return;
        const templateName = welcome
            ? participants.filter((participant) => participant.jid).map((participant) => `@${participant.jid.split("@")[0]}`).join(" ")
            : participants.map((participant) => participant.name).join(", ");
        const text = renderTemplate(template, templateName, groupName);
        const mentions = welcome
            ? participants.map((participant) => participant.jid).filter(Boolean)
            : [];
        await sock.sendMessage(groupJid, {
            text,
            ...(mentions.length ? { mentions } : {}),
        });
    };

    const cleanupRecentMessages = (now) => {
        if (recentMessages.size < 5000 || now - lastCleanupAt < 60 * 1000) return;
        lastCleanupAt = now;
        for (const [key, state] of recentMessages) {
            if (now - state.lastSeenAt > 5 * 60 * 1000) recentMessages.delete(key);
        }
    };

    const handleGroupMessage = async (sock, message) => {
        const groupJid = String(message?.key?.remoteJid || "");
        const participant = String(message?.key?.participant || "");
        if (!groupJid.endsWith("@g.us") || !participant || message.key.fromMe) return false;

        const groupId = groupJid.split("@")[0];
        const settings = await getFeatureSettings(groupId);
        if (!settings.antiSpamEnabled) return false;

        const now = Date.now();
        const key = `${groupId}:${participant}`;
        const windowMs = settings.antiSpamWindowSeconds * 1000;
        let state = recentMessages.get(key);
        if (!state) {
            state = { timestamps: [], lastActionAt: 0, lastSeenAt: now };
            recentMessages.set(key, state);
        }
        state.timestamps = state.timestamps.filter((timestamp) => now - timestamp < windowMs);
        state.timestamps.push(now);
        state.lastSeenAt = now;
        cleanupRecentMessages(now);

        if (state.timestamps.length <= settings.antiSpamLimit) return false;
        const senderIdentity = getParticipantIdentity({
            id: participant,
            phoneNumber: message.key.participantPn,
        });
        const groupAdmins = await getGroupAdminIdentities(sock, groupJid);
        if (!groupAdmins || groupAdmins.has(senderIdentity.id) || groupAdmins.has(senderIdentity.lid)) {
            return false;
        }
        if (settings.antiSpamAction === "delete" && message.key.id) {
            try {
                await sock.sendMessage(groupJid, { delete: message.key });
            } catch (error) {
                if (now - state.lastActionAt >= windowMs) {
                    state.lastActionAt = now;
                    console.error(`No se pudo eliminar un mensaje detectado como spam en ${groupId}:`, error);
                    await sock.sendMessage(groupJid, {
                        text: `@${participant.split("@")[0]}: reduce la frecuencia de mensajes.`,
                        mentions: [participant],
                    });
                }
            }
        } else if (now - state.lastActionAt >= windowMs) {
            state.lastActionAt = now;
            await sock.sendMessage(groupJid, {
                text: `@${participant.split("@")[0]}: reduce la frecuencia de mensajes.`,
                mentions: [participant],
            });
        }
        return true;
    };

    return { clearGroupFeatureSettings, handleGroupMessage, handleGroupParticipants };
};

const groupFeatures = createGroupFeatures({
    getGroupSettings: require("./db").getGroupSettings,
    getGroupSubject: require("./access").getGroupSubject,
    getParticipantIdentity: require("./access").getParticipantIdentity,
});

module.exports = {
    ...groupFeatures,
    createGroupFeatures,
};
