require("dotenv").config();
const { prefix } = process.env;
const { createAudioFile } = require("simple-tts-mp3");
const fs = require("fs");
const { errorHandler } = require("../lib/functions");
const { ensureTempDirectory, tempPath } = require("../lib/temp");

module.exports.run = async (sock, msg, args) => {
	const lang = ["af", "sq", "de", "ar", "bn", "my", "bs", "bg", "km", "kn", "ca", "cs", "zh", "zh-TW", "si", "ko", "hr", "da", "sk", "es", "et", "fi", "fr", "el", "gu", "hi", "nl", "hu", "id", "en", "is", "it", "ja", "la", "lv", "ml", "ms", "mr", "ne", "no", "pl", "pt", "ro", "ru", "sr", "sw", "sv", "su", "tl", "th", "ta", "te", "tr", "uk", "ur", "vi"];
	const arg =
		args[1] === undefined && args[0].join(" ").length >= 1
			? args[0]
			: args[1] === undefined
				? ""
				: args[1];
	if (arg.length <= 0)
		return sock.sendMessage(
			msg.key.remoteJid,
			{
				text: `Es necesario proporcionar un texto. Escribe ${prefix}tts [idioma (español por defecto)] [texto]. No es necesario escribir los corchetes/parentesis.`,
			},
			{ quoted: msg },
		);

	try {
		if (lang.indexOf(arg[0]) != -1) {
			const ln = arg.shift();
			if (arg.length <= 0)
				return sock.sendMessage(
					msg.key.remoteJid,
					{
						text: `Es necesario proporcionar un texto. Escribe ${prefix}tts [idioma (español por defecto)] [texto]. No es necesario escribir los corchetes/parentesis.`,
					},
					{ quoted: msg },
				);
			await ensureTempDirectory();
			const file = await createAudioFile(arg.join(" "), tempPath("tts"), ln).catch(async (e) => { await errorHandler(sock, msg, 'tts', e); });
			await sock.sendMessage(
				msg.key.remoteJid,
				{
					audio: {
						url: file,
					},
					mimetype: "audio/mpeg",
				},
				{ quoted: msg },
			);
		} else {
			await ensureTempDirectory();
			const file = await createAudioFile(arg.join(" "), tempPath("tts"), 'es').catch(async (e) => { await errorHandler(sock, msg, 'tts', e); });
			await sock.sendMessage(
				msg.key.remoteJid,
				{
					audio: {
						url: file,
					},
					mimetype: "audio/mpeg",
				},
				{ quoted: msg },
			);
		}
	} catch (e) {
		await errorHandler(sock, msg, module.exports.config.name, e);
	}
	while (fs.existsSync(tempPath("tts.mp3"))) {
		fs.unlinkSync(tempPath("tts.mp3"));
	}

};

module.exports.config = {
	name: `tts`,
	alias: [`ts`],
	type: `misc`,
	description: `Crea un audio según el texto proporcionado y en un idioma preferido (español por defecto). Usa ${prefix}lang para ver los idiomas permitidos.`,
};
