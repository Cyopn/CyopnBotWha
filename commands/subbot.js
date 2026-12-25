const { errorHandler } = require("../lib/functions");
const { recordAdminAction } = require("../lib/admin_audit");
const { getMessageIds, isOwner } = require("../lib/access");
const { getSubbotManager, normalizePhone } = require("../lib/subbot_manager");
const prefix = String(process.env.prefix || "!");

module.exports.run = async (sock, msg, args) => {
    const chat = String(msg?.key?.remoteJid || "");
    if (chat.endsWith("@g.us")) {
        return sock.sendMessage(chat, { text: "Por seguridad, administra tu subbot desde un chat privado con el bot." }, { quoted: msg });
    }

    try {
        const argv = Array.isArray(args?.[0])
            ? args[0].map((item) => String(item).trim().toLowerCase()).filter(Boolean)
            : [];
        const action = argv[0];
        if (["pending", "pendientes", "approve", "aprobar", "revoke", "revocar"].includes(action)) {
            if (!isOwner(msg)) {
                return sock.sendMessage(chat, { text: "Solo el propietario puede autorizar el uso de subbots." }, { quoted: msg });
            }
            const manager = getSubbotManager();
            if (action === "pending" || action === "pendientes") {
                const pending = (await manager.getSessions()).filter((session) => !session.authorized);
                const list = pending.slice(0, 20)
                    .map((session) => `${session.ownerPhone} · ${session.id} · ${session.status}`)
                    .join("\n");
                const more = pending.length > 20 ? `\n...y ${pending.length - 20} más.` : "";
                return sock.sendMessage(chat, {
                    text: pending.length
                        ? `Subbots pendientes de autorización (${pending.length}):\n${list}${more}\nAutoriza con ${prefix}subbot approve <ID>.`
                        : "No hay subbots pendientes de autorización.",
                }, { quoted: msg });
            }

            const sessionId = argv[1] || "";
            if (!/^[a-f0-9]{32}$/.test(sessionId)) {
                return sock.sendMessage(chat, {
                    text: `Uso: ${prefix}subbot approve <ID> o ${prefix}subbot revoke <ID>.`,
                }, { quoted: msg });
            }
            const authorized = action === "approve" || action === "aprobar";
            const session = await manager.setSessionAuthorization(sessionId, authorized);
            await recordAdminAction({
                actor: getMessageIds(msg).userId,
                action: authorized ? "subbot-authorized" : "subbot-authorization-revoked",
                target: `${session.id} (${session.ownerPhone})`,
            });
            return sock.sendMessage(chat, {
                text: `Uso del subbot ${session.ownerPhone} ${authorized ? "autorizado" : "revocado"}.`,
            }, { quoted: msg });
        }

        if (argv.length && !["qr", "code", "codigo"].includes(action)) {
            return sock.sendMessage(chat, {
                text: `Uso: ${prefix}subbot qr|code para elegir el método, ${prefix}subbot pending para revisar solicitudes, ${prefix}subbot approve <ID> o ${prefix}subbot revoke <ID>.`,
            }, { quoted: msg });
        }

        const method = action === "qr" ? "qr" : "code";
        const phoneJid = [msg?.key?.remoteJid, msg?.key?.remoteJidAlt]
            .find((jid) => String(jid || "").endsWith("@s.whatsapp.net")) || chat;
        const ownerPhone = normalizePhone(phoneJid);
        const { session, pairingCode, qrCode } = await getSubbotManager().requestPairing(ownerPhone, phoneJid, method);
        if (qrCode) {
            const image = Buffer.from(qrCode.slice(qrCode.indexOf(",") + 1), "base64");
            return sock.sendMessage(chat, {
                image,
                caption: `Escanea este QR desde WhatsApp > Dispositivos vinculados > Vincular un dispositivo. Vence en 5 minutos.\n\nLa sesión no podrá usarse hasta que el propietario la autorice.\nAdminístrala en ${getPortalUrl()}\nID de sesión: ${session.id}`,
            }, { quoted: msg });
        }
        if (!pairingCode) {
            return sock.sendMessage(chat, {
                text: `Tu subbot ya está conectado. El propietario debe autorizarlo antes de poder usarlo.\nAdminístralo en ${getPortalUrl()}`,
            }, { quoted: msg });
        }
        await sock.sendMessage(chat, {
            text: `Código de vinculación (8 caracteres): *${pairingCode}*\n\nEn tu teléfono, abre WhatsApp > Dispositivos vinculados > Vincular un dispositivo e introduce el código. Vence en 5 minutos.\n\nLa sesión no podrá usarse hasta que el propietario la autorice.\nAdminístrala en ${getPortalUrl()}\nID de sesión: ${session.id}`,
        }, { quoted: msg });
    } catch (error) {
        await errorHandler(sock, msg, module.exports.config.name, error);
    }
};

const getPortalUrl = () => {
    const configuredUrl = String(process.env.app_url || "").trim().replace(/\/+$/, "");
    if (configuredUrl) return `${configuredUrl}/subbot-admin`;
    const port = String(process.env.port || "4000");
    return `http://localhost:${port}/subbot-admin`;
};

module.exports.config = {
    name:  `subbot`,
    alias: [`serbot`],
    type: `private`,
    description: `Vincula y administra tu propio subbot.`,
};
