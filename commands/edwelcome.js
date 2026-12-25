require("dotenv").config();
const { errorHandler } = require("../lib/functions");
const { getGroupSettings, setGroupSetting } = require("../lib/db");
const { clearGroupFeatureSettings } = require("../lib/group_features");
const { isGroupAdminForMessage } = require("../lib/access");

const getPortalUrl = () => {
    const configuredUrl = String(process.env.app_url || "").trim().replace(/\/+$/, "");
    if (configuredUrl) return { url: `${configuredUrl}/group-admin`, isPublic: true };
    const port = String(process.env.port || "4000");
    return { url: `http://localhost:${port}/group-admin`, isPublic: false };
};

module.exports.run = async (sock, msg) => {
    const groupJid = String(msg?.key?.remoteJid || "");
    if (!groupJid.endsWith("@g.us")) {
        return await sock.sendMessage(
            groupJid,
            { text: "Este comando solo está disponible en grupos." },
            { quoted: msg },
        );
    }

    try {
        if (!await isGroupAdminForMessage(sock, msg)) {
            return await sock.sendMessage(
                groupJid,
                { text: "Debes ser administrador del grupo para cambiar esta configuración." },
                { quoted: msg },
            );
        }

        const groupId = groupJid.split("@")[0];
        const settings = await getGroupSettings(groupId);
        const enabled = settings.welcomeEnabled !== true;
        if (!await setGroupSetting(groupId, "welcomeEnabled", enabled)) {
            throw new Error("No se pudo guardar la configuración de bienvenida.");
        }
        clearGroupFeatureSettings(groupId);

        if (enabled) {
            const portal = getPortalUrl();
            const visibilityNotice = portal.isPublic
                ? ""
                : "\nConfigura app_url en .env con la dirección pública para que los administradores puedan abrirlo.";
            return await sock.sendMessage(
                groupJid,
                {
                    text: `La bienvenida está activada.\nAdministra el mensaje desde el portal de administradores: ${portal.url}${visibilityNotice}`,
                },
                { quoted: msg },
            );
        }

        return sock.sendMessage(
            groupJid,
            { text: "La bienvenida está desactivada." },
            { quoted: msg },
        );
    } catch (error) {
        await errorHandler(sock, msg, module.exports.config.name, error);
    }
};

module.exports.config = {
    name: `edwelcome`,
    alias: [`edw`],
    type: `group`,
    description: `Activa o desactiva el mensaje de bienvenida del grupo y muestra el portal de administradores.`,
};
