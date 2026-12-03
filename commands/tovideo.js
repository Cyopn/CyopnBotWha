require("dotenv").config();
const { prefix, py_cmd_vid } = process.env;
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
const { writeFile, unlink } = require("fs/promises");
const { errorHandler } = require("../lib/functions");
const { exec } = require("child_process");
const { ensureTempDirectory, tempPath } = require("../lib/temp");

module.exports.run = async (sock, msg, args) => {
    const s =
        msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
            ?.stickerMessage;
    if (s === undefined || s === null)
        return sock.sendMessage(
            msg.key.remoteJid,
            {
                text: `Usa ${prefix}toimg respondiendo a un sticker.`,
            },
            { quoted: msg },
        );
    try {
        const w = await downloadContentFromMessage(s, "sticker");
        let buffer = Buffer.from([]);
        for await (const chunk of w) {
            buffer = Buffer.concat([buffer, chunk]);
        }
        await ensureTempDirectory();
        const inputPath = tempPath("w.webp");
        const outputPath = tempPath("w.mp4");
        await writeFile(inputPath, buffer);
        exec(`${py_cmd_vid}`, async (error, stdout, stderr) => {
            if (error) {
                await errorHandler(sock, msg, module.exports.config.name, error);
                return;
            }
            await sock.sendMessage(
                msg.key.remoteJid,
                {
                    caption: "w",
                    video: { url: outputPath },
                },
                { quoted: msg },
            );
            await unlink(outputPath);
            await unlink(inputPath);
        });
    } catch (e) {
        await errorHandler(sock, msg, module.exports.config.name, e);
    }
};

module.exports.config = {
    name: "tovideo",
    alias: [`tv`],
    type: `misc`,
    description: `Convierte a vídeo un sticker animado ya enviado, respondiendo a él.`,
};
