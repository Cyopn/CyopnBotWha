const fs = require("fs");
const { Sticker, StickerTypes } = require("wa-sticker-formatter");
const path = require("path");
require("dotenv").config();
const { owner } = process.env;
let FormData;
let Blob;
import("formdata-node").then((r) => {
	FormData = r.FormData;
	Blob = r.Blob;
});
const { JSDOM } = require("jsdom");
var __importDefault = (this && this.__importDefault) || function (mod) {
	return (mod && mod.__esModule) ? mod : { "default": mod };
};
const got = __importDefault(require("got-cjs"));
const {
	downloadContentFromMessage,
	proto,
	prepareWAMessageMedia,
	generateWAMessageFromContent,
} = require("@whiskeysockets/baileys");
const { execSync, spawnSync } = require("child_process");
const ffmpegStatic = require("ffmpeg-static");
const crypto = require("crypto");
const {
	ensureTempDirectorySync,
	tempDirectory,
	tempPath,
} = require("./temp");
let sharp;
try {
	sharp = require("sharp");
} catch (e) {
	sharp = null;
}

const STICKER_SIZE = 512;
const MAX_STATIC_SIZE = 95 * 1024;
const MAX_ANIMATED_SIZE = 490 * 1024;
const MAX_VIDEO_DURATION = 10;
const DEFAULT_FPS = 15;

/**
 * Función asíncrona para obtener los comandos existentes en el directorio ./commands.
 * @returns Diccionario con todos los comandos con su respectivo alias, tipo, descripción y descripción detallada.
 */
const getCommands = async () => {
	const command = [];
	const alias = [];
	const type = [];
	const desc = [];
	const expects = [];
	const returns = [];

	const files = fs.readdirSync(path.resolve("./commands"));
	const jsfile = files
		.filter((f) => f.split(".").pop() === "js")
		.sort((a, b) => a.localeCompare(b));

	if (jsfile.length <= 0) {
		return { command, alias, type, desc };
	}

	jsfile.forEach((f) => {
		const pull = require(`../commands/${f}`);
		if (!pull?.config?.name) return;
		command.push(pull.config.name);
		alias.push(Array.isArray(pull.config.alias) ? pull.config.alias : []);
		type.push(pull.config.type || "misc");
		desc.push(pull.config.description || "Sin descripcion.");
		expects.push(Array.isArray(pull.config.expects) ? pull.config.expects : []);
		returns.push(Array.isArray(pull.config.returns) ? pull.config.returns : []);
	});

	return { command, alias, type, desc, expects, returns };
};

/**
 * Carga los grupos en la base de datos.
 * @param {Object} client Cliente/bot
 */
/* const loadDatabase = async (client) => {
	const a = await client.getAllChats();
	a.forEach((r) => {
		if (r.isGroup) {
			if (!dbs.has(r.id.replace("@g.us", ""))) {
				dbs.set(r.id.replace("@g.us", ""), {
					welcome: false,
					level: false,
				});
			}
		}
	});
}; */


/**
 * Carga un archivo JSON a un objeto en tiempo de ejecucion
 * @returns Archivo JSON actualizado
 */
const loadJson = async () => {
	const filePath = tempPath("praw.json");
	try {
		const data = await fs.promises.readFile(filePath);
		const obj = JSON.parse(data);
		return obj;
	} catch (err) {
	}
};

/**
 * Formatear tiempo de segundos a minutos
 * @param {Number} time Tiempo en segundos
 * @return {String} Tiempo formateado
 * */
const fixTime = async (time) => {
	let hrs = ~~(time / 3600);
	let mins = ~~((time % 3600) / 60);
	let secs = ~~time % 60;
	let result = "";
	if (hrs > 0) {
		result += "" + hrs + ":" + (mins < 10 ? "0" : "");
	}
	result += "" + mins + ":" + (secs < 10 ? "0" : "");
	result += "" + secs;
	return result;
};

/**
 * Resuelve los atributos de un enlace de youtube
 * @param {String} args Enlace de youtube a resolver
 * @returns Atributos del enlace de youtube
 */
/* const ytSolver = async (args) => {
	let dict = {
		status: 200,
		title: "",
		author: "",
		time: "",
		error: "",
		thumb: "",
	};
	try {
		const info = await ytdl.getInfo(args);
		dict["title"] = info.videoDetails.title
			.toString()
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "");
		dict["author"] = info.videoDetails.author.name;
		dict["time"] = await fixTime(parseInt(info.videoDetails.lengthSeconds));
		let i = 0;
		info.videoDetails.thumbnails.forEach((r) => {
			if (r.height > i) {
				i = r.height;
				dict["thumb"] = r.url;
			} else {
				return;
			}
		});
	} catch (e) {
		dict["status"] = 404;
		dict["error"] = e.toString();
	}
	return dict;
}; */

/**
 * Crea un sticker a partir de una imagen.
 * @param {TransformStream} image Imagen a convertir a sticker
 * @returns Buffer
 */
const sticker = async (media, options = {}) => {
	const {
		quality = 90,
		animated = false,
	} = options;
	const s = new Sticker(media, {
		pack: "CyopnBot",
		author: "ig: @cyopn_",
		type: animated ? StickerTypes.ANIMATED : StickerTypes.FULL,
		quality,
	});
	const buffer = await s.toBuffer();
	return buffer;
};

/**
 * Codifica un video para ser usado como sticker.
 * @param {ArrayBuffer} buffer Buffer del video a codificar
 * @param {{fps: number, quality: number, duration: number}} options Opciones de codificación 
 * @returns {ArrayBuffer} Buffer del video codificado
 */
const encodeStickerVideo = async (
	buffer,
	{
		fps = DEFAULT_FPS,
		quality = 70,
		duration = MAX_VIDEO_DURATION,
	} = {},
) => {
	ensureTempDirectorySync();
	const suffix = crypto.randomBytes(4).toString("hex");
	const inputPath = tempPath(`sticker-in-${Date.now()}-${suffix}`);
	const outputPath = tempPath(`sticker-out-${Date.now()}-${suffix}.webp`);
	try {
		fs.writeFileSync(inputPath, buffer);
		const ffmpegArgs = [
			"-y",
			"-i",
			inputPath,
			"-an",
			"-t",
			String(duration),
			"-vf",
			[
				`scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=decrease`,
				"format=rgba",
				`pad=${STICKER_SIZE}:${STICKER_SIZE}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
				`fps=${fps}`,
				"format=yuva420p",
			].join(","),
			"-c:v",
			"libwebp",
			"-lossless",
			"0",
			"-q:v",
			String(quality),
			"-compression_level",
			"6",
			"-preset",
			"picture",
			"-pix_fmt",
			"yuva420p",
			"-loop",
			"0",
			"-vsync",
			"0",
			outputPath,
		];
		const result = spawnSync(ffmpegStatic || "ffmpeg", ffmpegArgs, {
			stdio: "pipe",
		});
		if (result.status !== 0) {
			return null;
		}
		if (!fs.existsSync(outputPath)) {
			return null;
		}
		return fs.readFileSync(outputPath);
	} catch (error) {
		return null;
	} finally {
		try {
			if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
		} catch { }
		try {
			if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
		} catch { }
	}
};


/**
 * Normaliza un video para ser usado como sticker.
 * @param {ArrayBuffer} buffer Buffer del video a normalizar
 * @returns {ArrayBuffer} Buffer del video normalizado
 */
const normalizeStickerVideo = async (buffer) => {
	const attempts = [
		{ fps: 15, quality: 70, duration: 10 },
		{ fps: 15, quality: 60, duration: 9 },
		{ fps: 12, quality: 50, duration: 8 },
		{ fps: 10, quality: 40, duration: 7 },
		{ fps: 10, quality: 30, duration: 6 },
		{ fps: 8, quality: 30, duration: 5 },
		{ fps: 8, quality: 20, duration: 4 },
		{ fps: 6, quality: 20, duration: 3 },
	];
	for (const settings of attempts) {
		const result = await encodeStickerVideo(buffer, settings);
		if (!result) {
			continue;
		}
		if (result.length <= 350 * 1024) {
			return result;
		}
	}
	return null;
};

/**
 * Crea un sticker estático a partir de un buffer.
 * @param {ArrayBuffer} buffer Buffer de la imagen a convertir
 * @returns {ArrayBuffer} Buffer del sticker creado
 */
const createStaticSticker = async (buffer) => {
	const qualities = [95, 90, 85, 80, 75, 70, 65, 60];
	for (const quality of qualities) {
		const prepared = await sharp(buffer, {
			animated: false,
		})
			.rotate()
			.resize(512, 512, {
				fit: "contain",
				background: {
					r: 0,
					g: 0,
					b: 0,
					alpha: 0,
				},
				withoutEnlargement: false,
			})
			.webp({
				quality,
				effort: 6,
				smartSubsample: true,
			})
			.toBuffer();
		const result = await sticker(prepared, {
			quality: 90,
			animated: false,
		});
		if (result.length <= MAX_STATIC_SIZE) {
			return result;
		}
	}
	return null;
};

/**
 * Crea un sticker animado a partir de un vídeo o GIF.
 * @param {Buffer} buffer Medio original
 * @returns {Buffer} Sticker animado final
 */
const createAnimatedSticker = async (buffer) => {
	const prepared = await normalizeStickerVideo(buffer);
	if (!prepared) {
		return null;
	}
	const result = await sticker(prepared, {
		quality: 50,
		animated: true,
	});
	if (!result || result.length > MAX_ANIMATED_SIZE) {
		return null;
	}
	return result;
};

const SOUND_STICKER_AUDIO_FIELD = 26;
let soundStickerProtoPatched = false;

const findLengthDelimitedField = (bytes, fieldNumber) => {
	let offset = 0;
	const readVarint = () => {
		let value = 0;
		let factor = 1;
		for (let i = 0; i < 10; i++) {
			if (offset >= bytes.length) throw new Error("Truncated protobuf varint.");
			const byte = bytes[offset++];
			value += (byte & 0x7f) * factor;
			if ((byte & 0x80) === 0) return value;
			factor *= 128;
		}
		throw new Error("Invalid protobuf varint.");
	};
	const skipVarint = () => {
		while (offset < bytes.length) {
			if ((bytes[offset++] & 0x80) === 0) return;
		}
		throw new Error("Truncated protobuf varint.");
	};

	while (offset < bytes.length) {
		const tag = readVarint();
		const field = Math.floor(tag / 8);
		const wireType = tag & 7;
		if (wireType === 0) {
			skipVarint();
		} else if (wireType === 1) {
			offset += 8;
		} else if (wireType === 2) {
			const length = readVarint();
			const start = offset;
			offset += length;
			if (offset > bytes.length) throw new Error("Truncated protobuf field.");
			if (field === fieldNumber) return bytes.subarray(start, offset);
		} else if (wireType === 5) {
			offset += 4;
		} else {
			throw new Error(`Unsupported protobuf wire type: ${wireType}.`);
		}
		if (offset > bytes.length) throw new Error("Truncated protobuf field.");
	}
	return null;
};

const patchSoundStickerProto = () => {
	if (soundStickerProtoPatched) return;
	const stickerProto = proto.Message?.StickerMessage;
	const audioProto = proto.Message?.AudioMessage;
	if (!stickerProto || !audioProto) {
		throw new Error("Baileys does not expose StickerMessage and AudioMessage protobufs.");
	}

	if (!Object.prototype.hasOwnProperty.call(stickerProto.prototype, "audioMessage")) {
		stickerProto.prototype.audioMessage = null;
	}

	const encodeSticker = stickerProto.encode;
	stickerProto.encode = function (message, writer) {
		writer = encodeSticker.call(this, message, writer);
		if (message?.audioMessage != null) {
			writer.uint32((SOUND_STICKER_AUDIO_FIELD << 3) | 2).fork();
			audioProto.encode(message.audioMessage, writer);
			writer.ldelim();
		}
		return writer;
	};

	const decodeSticker = stickerProto.decode;
	stickerProto.decode = function (reader, length) {
		const isBytes = reader instanceof Uint8Array;
		const source = isBytes ? reader : reader?.buf;
		const start = isBytes ? 0 : reader?.pos || 0;
		const end = isBytes
			? (length === undefined ? reader.length : length)
			: (length === undefined ? reader?.len : start + length);
		const message = decodeSticker.call(this, reader, length);
		if (source && Number.isInteger(end) && end >= start) {
			const audioBytes = findLengthDelimitedField(
				source.subarray(start, end),
				SOUND_STICKER_AUDIO_FIELD,
			);
			if (audioBytes) message.audioMessage = audioProto.decode(audioBytes);
		}
		return message;
	};

	const fromObject = stickerProto.fromObject;
	stickerProto.fromObject = function (value) {
		const message = fromObject.call(this, value);
		if (value?.audioMessage != null) {
			message.audioMessage = audioProto.fromObject(value.audioMessage);
		}
		return message;
	};

	const toObject = stickerProto.toObject;
	stickerProto.toObject = function (message, options) {
		const value = toObject.call(this, message, options);
		if (message?.audioMessage != null) {
			value.audioMessage = audioProto.toObject(message.audioMessage, options);
		}
		return value;
	};

	soundStickerProtoPatched = true;
};

const sendSoundSticker = async (sock, jid, stickerBuffer, audioBuffer, seconds) => {
	patchSoundStickerProto();
	if (!sock.user?.id || typeof sock.waUploadToServer !== "function") {
		throw new Error("WhatsApp socket is not ready to upload sticker audio.");
	}

	const audioSeconds = Math.max(1, Math.min(10, Math.round(Number(seconds) || 1)));
	const [stickerContent, audioContent] = await Promise.all([
		prepareWAMessageMedia(
			{ sticker: stickerBuffer },
			{ upload: sock.waUploadToServer },
		),
		prepareWAMessageMedia(
			{
				audio: audioBuffer,
				mimetype: "audio/ogg; codecs=opus",
				seconds: audioSeconds,
				ptt: false,
			},
			{ upload: sock.waUploadToServer },
		),
	]);

	if (!stickerContent.stickerMessage || !audioContent.audioMessage) {
		throw new Error("Baileys could not prepare the sound sticker media.");
	}
	stickerContent.stickerMessage.audioMessage = audioContent.audioMessage;

	const outgoing = generateWAMessageFromContent(jid, stickerContent, {
		userJid: sock.user.id,
	});
	await sock.relayMessage(jid, outgoing.message, {
		messageId: outgoing.key.id,
	});
};

const cleanupSoundStickerTemp = async (directory) => {
	const tempRoot = path.resolve(tempDirectory);
	const target = path.resolve(directory);
	if (
		path.dirname(target) !== tempRoot ||
		!path.basename(target).startsWith("sound-sticker-")
	) {
		throw new Error("Refusing to remove a directory outside the sound-sticker temp workspace.");
	}
	await fs.promises.rm(target, { recursive: true, force: true });
};

/**
 * Convierte Buffer a ArrayBuffer
 * @param {Buffer} buffer Buffer a convertir
 * @returns ArrayBuffer
 */
const toArrayBuffer = async (buffer) => {
	const ab = new ArrayBuffer(buffer.length);
	const view = new Uint8Array(ab);
	for (let i = 0; i < buffer.length; ++i) {
		view[i] = buffer[i];
	}
	return ab;
};

/**
 * Convierte webp a pgn
 * @param {TransformStream} media Media a convertir
 * @returns URL
 */
const toPng = async (media) => {
	const form = new FormData();
	const blob = new Blob([await toArrayBuffer(media)]);
	form.append("new-image-url", "");
	form.append("new-image", blob, "image.webp");
	const res = await fetch("https://ezgif.com/webp-to-png", {
		method: "POST",
		body: form,
	});
	const html = await res.text();
	const { document } = new JSDOM(html).window;
	const form2 = new FormData();
	const obj = {};
	for (const input of document.querySelectorAll("form input[name]")) {
		obj[input.name] = input.value;
		form2.append(input.name, input.value);
	}
	const res2 = await fetch("https://ezgif.com/webp-to-png/" + obj.file, {
		method: "POST",
		body: form2,
	});
	const html2 = await res2.text();
	const { document: document2 } = new JSDOM(html2).window;
	return new URL(
		document2.querySelector("div#output > p.outfile > img").src,
		res2.url,
	).toString();
};

/**
 * Convierte webp a mp4
 * @param {TransformStream} media Media a convertir
 * @returns URL
 */
const toMp4 = async (media) => {
	const form = new FormData();
	const blob = new Blob([await toArrayBuffer(media)]);
	form.append("new-image-url", "");
	form.append("new-image", blob, "image.webp");
	const res = await fetch("https://ezgif.com/webp-to-mp4", {
		method: "POST",
		body: form,
	});
	const html = await res.text();
	const { document } = new JSDOM(html).window;
	const form2 = new FormData();
	const obj = {};
	for (const input of document.querySelectorAll("form input[name]")) {
		obj[input.name] = input.value;
		form2.append(input.name, input.value);
	}
	const res2 = await fetch("https://ezgif.com/webp-to-mp4/" + obj.file, {
		method: "POST",
		body: form2,
	});
	const html2 = await res2.text();
	const { document: document2 } = new JSDOM(html2).window;
	return new URL(
		document2.querySelector("div#output > p.outfile > video > source").src,
		res2.url,
	).toString();
};

/**
 * Convierte tgs (pegatina de telegram) a gif
 * @param {TransformStream} media Media a convertir
 * @returns URL
 */
const tgsConverter = async (media) => {
	const form = new FormData();
	const blob = new Blob([await toArrayBuffer(media)]);
	form.append("new-image-url", "");
	form.append("new-image", blob, "image.tgs");
	const res = await fetch("https://ezgif.com/tgs-to-gif", {
		method: "POST",
		body: form,
	});
	const html = await res.text();
	const { document } = new JSDOM(html).window;
	const form2 = new FormData();
	const obj = {};
	for (const input of document.querySelectorAll("form input[name]")) {
		obj[input.name] = input.value;
		form2.append(input.name, input.value);
	}
	const res2 = await fetch("https://ezgif.com/tgs-to-gif/" + obj.file, {
		method: "POST",
		body: form2,
	});
	const html2 = await res2.text();
	const { document: document2 } = new JSDOM(html2).window;
	return new URL(
		document2.querySelector("div#output > p.outfile > img").src,
		res2.url,
	).toString();
};

/**
 * Obtiene la letra de una canción
 * @param {String} query busqueda de la letra de la cancion
 * @returns resultado de la busqueda
 */
const getLyrics = async (query) => {
	const data = await (0, got.default)(`https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(query)}`, {
		headers: {
			accept: 'application/json, text/plain, */*',
			'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/97.0.4692.71 Safari/537.36'
		}
	}).json();
	const result = (_b = (_a = data.response.sections.find((section) => {
		var _a;
		return ['song', 'lyric'].includes(section.type) &&
			((_a = section.hits) === null || _a === void 0 ? void 0 : _a.find((hit) => ['song', 'lyric'].includes(hit.type)));
	}).hits) === null || _a === void 0 ? void 0 : _a.find((hit) => ['song', 'lyric'].includes(hit.type))) === null || _b === void 0 ? void 0 : _b.result;
	if (!result)
		throw new Error(`Can't get json!\n${JSON.stringify(data)}`);
	const { artist_names, title, url } = result;
	if (!url)
		throw new Error(`Can't get lyrics!\n${JSON.stringify(data, null, 2)}`);
	const html = await (0, got.default)(url).text();
	const { document } = new JSDOM(html).window;
	const results = document.querySelector('div#lyrics-root > div[data-lyrics-container="true"]').innerHTML.replace(/<\/?[^>]+(>|$)/g, '\n').split('\n').filter((line) => line.trim()).join('\n');
	const res = {
		title,
		author: artist_names,
		lyrics: results,
		link: url
	};
	return res;
};

/**
 * Maneja los errores de los comandos
 * @param {import('whatsapp-web.js').Client} sock Cliente de WhatsApp
 * @param {import('whatsapp-web.js').Message} msg Mensaje que generó el error
 * @param {string} command Comando que generó el error
 * @param {Error} err Error que se generó
 */
const errorHandler = async (sock, msg, command, err) => {
	const sub = msg.key.remoteJid.includes("g.us")
		? await sock.groupMetadata(msg.key.remoteJid)
		: {
			subject: msg.pushName || msg.key.remoteJid.split("@")[0],
		};
	try {
		console.error(`Error en ${command} - ${sub.subject}\n${String(err)}\nMensaje:`, msg);
	} catch (e) {
		console.error(`try-catch ${e}`);
	}

	await sock.sendMessage(`${owner}@s.whatsapp.net`, {
		text: `Error en ${command} - ${sub.subject}\n${String(err)}\nMensaje:` + JSON.stringify(msg, null, 2),
	});

	await sock.sendMessage(
		msg.key.remoteJid,
		{
			text: "Ocurrió un error inesperado.",
		},
		{ quoted: msg },
	);
};

/**
 * Almacena los mensajes en el sistema de archivos
 * @param {import('whatsapp-web.js').Message} msg Mensaje a almacenar
 */
const msgStorage = async (msg) => {
	try {
		const remoteJid = msg.key.remoteJid.split("@")[0];
		const type =
			msg.message.imageMessage ||
				msg.message?.viewOnceMessage?.message?.imageMessage ||
				msg.message?.viewOnceMessageV2?.message?.imageMessage
				? "image"
				: msg.message?.videoMessage ||
					msg.message?.viewOnceMessage?.message?.videoMessage ||
					msg.message?.viewOnceMessageV2?.message?.videoMessage
					? "video"
					: undefined;

		const m = msg.message?.imageMessage
			? msg.message?.imageMessage
			: msg.message?.videoMessage
				? msg.message?.videoMessage
				: msg.message?.viewOnceMessage?.message?.imageMessage
					? msg.message?.viewOnceMessage?.message?.imageMessage
					: msg.message?.viewOnceMessage?.message?.videoMessage
						? msg.message?.viewOnceMessage?.message?.videoMessage
						: msg.message?.viewOnceMessageV2?.message?.imageMessage
							? msg.message?.viewOnceMessageV2?.message?.imageMessage
							: msg.message?.viewOnceMessageV2?.message?.videoMessage
								? msg.message?.viewOnceMessageV2?.message?.videoMessage
								: undefined;
		if (m === undefined || m === null || type === undefined || type === null) return;
		const w = await downloadContentFromMessage(m, type);
		w.pipe(fs.createWriteStream(`./media_storage/${remoteJid}D${new Date().toLocaleDateString().replaceAll("/", "-")}T${new Date().toLocaleTimeString().replaceAll(":", "-")}${type === "image" ? "jpg" : "mp4"}`));
	} catch (e) {
	}
};

/**
 * Copia un directorio y su contenido a otro lugar
 * @param {string} src Ruta del directorio de origen
 * @param {string} dest Ruta del directorio de destino
 */
const copyDir = (src, dest) => {
	fs.mkdirSync(dest, { recursive: true });
	for (const item of fs.readdirSync(src, { withFileTypes: true })) {
		const from = path.join(src, item.name);
		const to = path.join(dest, item.name);
		if (item.isDirectory()) copyDir(from, to);
		else fs.copyFileSync(from, to);
	}
}

/**
 * Reemplaza la imagen base64 en un archivo JSON
 * @param {string} jsonPath Ruta del archivo JSON
 * @param {string} dataUri URI de datos de la imagen base64
 */
const replaceBase64Image = (jsonPath, dataUri) => {
	const json = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
	if (!Array.isArray(json.assets)) {
		throw new Error("JSON sem assets.");
	}
	const asset = json.assets.find(a => typeof a?.p === "string" && a.p.startsWith("data:image/"));
	if (!asset) {
		throw new Error("Nenhuma imagem base64 encontrada no Lottie.");
	}
	asset.p = dataUri;
	fs.writeFileSync(jsonPath, JSON.stringify(json));
}

/**
 * Comprime una carpeta en un archivo ZIP y lo renombra a .was
 * @param {string} folder Carpeta a comprimir
 * @param {string} output Ruta del archivo de salida
 */
const zipToWas = (folder, output) => {
	fs.mkdirSync(path.dirname(output), { recursive: true });
	const zipPath = output.replace(/\.was$/i, ".zip");
	if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
	if (fs.existsSync(output)) fs.unlinkSync(output);
	execSync(`zip -r "${zipPath}" .`, { cwd: folder, stdio: "ignore" });
	fs.renameSync(zipPath, output);
}

/**
 * Construye un sticker Lottie a partir de un buffer de imagen
 * @param {Buffer} buffer Buffer de la imagen
 * @returns {Promise<string>} Ruta del archivo .was generado
 */
const buildLottieSticker = async (buffer) => {
	const baseFolder = path.join(__dirname, "base");
	const wasPath = tempPath("jurubeba.was");
	const jsonPath = "animation/animation_secondary.json";
	ensureTempDirectorySync();
	const tempDir = fs.mkdtempSync(tempPath("lottie-"));
	try {
		copyDir(baseFolder, tempDir);
		replaceBase64Image(path.join(tempDir, jsonPath), `data:image/png;base64,${buffer.toString("base64")}`);
		zipToWas(tempDir, wasPath);
	} catch (e) {
		throw new Error("Error al construir el sticker Lottie: " + e.toString());
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
	return wasPath;
}

/**
 * Recodifica un video de Twitter a un formato compatible
 * @param {Buffer} buffer Buffer del video
 * @returns {Promise<Buffer|null>} Buffer del video recodificado o null si falla
 */
const recodeVideo = async (buffer) => {
	ensureTempDirectorySync();
	const suffix = crypto.randomBytes(4).toString("hex");
	const inputPath = tempPath(`twitter-in-${Date.now()}-${suffix}.mp4`);
	const outputPath = tempPath(`twitter-out-${Date.now()}-${suffix}.mp4`);
	try {
		fs.writeFileSync(inputPath, buffer);
		const ffmpegArgs = [
			"-y",
			"-i", inputPath,
			"-c:v", "libx264",
			"-pix_fmt", "yuv420p",
			"-an",
			"-movflags", "+faststart",
			"-preset", "fast",
			outputPath
		];
		const result = spawnSync("ffmpeg", ffmpegArgs, { stdio: "pipe" });
		if (result.status !== 0) {
			console.error("FFmpeg error al reparar video:", result.stderr.toString());
			return null;
		}
		if (!fs.existsSync(outputPath)) {
			console.error("FFmpeg no generó un archivo de salida.");
			return null;
		}
		return fs.readFileSync(outputPath);
	} catch (error) {
		console.error("Error inesperado procesando el video de Twitter:", error);
		return null;
	} finally {
		try { if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath); } catch { }
		try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch { }
	}
};

module.exports = {
	getCommands,
	loadJson,
	sticker,
	toPng,
	toMp4,
	tgsConverter,
	getLyrics,
	errorHandler,
	msgStorage,
	buildLottieSticker,
	createStaticSticker,
	createAnimatedSticker,
	sendSoundSticker,
	cleanupSoundStickerTemp,
	recodeVideo
};