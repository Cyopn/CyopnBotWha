require("dotenv").config();
const { prefix } = process.env;
const { errorHandler } = require("../lib/functions");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");
const fs = require("fs");
const ffmpeg = require("ffmpeg");
const { ensureTempDirectory, tempPath } = require("../lib/temp");

module.exports.run = async (sock, msg, args) => {
    try {
        const type =
            msg.message.imageMessage ||
                msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    ?.imageMessage ||
                msg.message?.viewOnceMessage?.message?.imageMessage ||
                msg.message?.viewOnceMessageV2?.message?.imageMessage ||
                msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    ?.viewOnceMessage?.message?.imageMessage ||
                msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    ?.viewOnceMessageV2?.message?.imageMessage
                ? "image"
                : msg.message?.videoMessage ||
                    msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                        ?.videoMessage ||
                    msg.message?.viewOnceMessage?.message?.videoMessage ||
                    msg.message?.viewOnceMessageV2?.message?.videoMessage ||
                    msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                        ?.viewOnceMessage?.message?.videoMessage ||
                    msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                        ?.viewOnceMessageV2?.message?.videoMessage
                    ? "video"
                    : undefined;
        const m = msg.message?.imageMessage
            ? msg.message?.imageMessage
            : msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                ?.imageMessage
                ? msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                    ?.imageMessage
                : msg.message?.videoMessage
                    ? msg.message?.videoMessage
                    : msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                        ?.videoMessage
                        ? msg.message?.extendedTextMessage?.contextInfo?.quotedMessage
                            ?.videoMessage
                        : undefined;
        if (m === undefined || m === null || type === undefined || type === null || type == "image") return await sock.sendMessage(
            msg.key.remoteJid,
            {
                text: `Envía un vídeo con el comando *${prefix}toaudio*, o bien responde a uno ya enviado.`,
            },
            { quoted: msg },
        );
        let w = await downloadContentFromMessage(m, type);
        await ensureTempDirectory();
        const videoPath = tempPath("video.mp4");
        const audioPath = tempPath("video.mp3");
        w.pipe(fs.createWriteStream(videoPath)).once("finish", () => {
            var process = new ffmpeg(videoPath);
            process.then(function (video) {
                video.fnExtractSoundToMP3(audioPath, async function (error, file) {
                    if (error) return await errorHandler(sock, msg, "toaudio", error);
                    await sock.sendMessage(
                        msg.key.remoteJid,
                        {
                            audio: fs.readFileSync(audioPath),
                            mimetype: "audio/mpeg",
                        },
                        { quoted: msg },
                    );
                    while (fs.existsSync(videoPath)) {
                        fs.unlinkSync(videoPath);
                    }
                    while (fs.existsSync(audioPath)) {
                        fs.unlinkSync(audioPath);
                    }
                });
            }, async function (err) {
                await errorHandler(sock, msg, "toaudio", err);
            });
        });
    } catch (e) {
        await errorHandler(sock, msg, module.exports.config.name, e);
    }
};

module.exports.config = {
    name: `toaudio`,
    alias: [`ta`],
    type: `misc`,
    description: `Convierte un vídeo a audio MP3.`,
};
