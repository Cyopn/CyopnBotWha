import { Boom } from "@hapi/boom";
import makeWASocket, {
	DisconnectReason,
	fetchLatestBaileysVersion,
	makeCacheableSignalKeyStore,
	useMultiFileAuthState,
} from "baileys";
import fs from "fs/promises";
import NodeCache from '@cacheable/node-cache'
import P from 'pino'
import sleep from 'ko-sleep'
import { createApp } from "./app";

require("dotenv").config();
const { msgStorage } = require("./lib/functions.js");
const { processGroup, evalLevel } = require("./lib/db.js");
const { handleGroupMessage, handleGroupParticipants } = require("./lib/group_features.js");
const { recordCommandMetric, recordMessageMetric } = require("./lib/admin_data.js");
const { recordGroupEvent, updateConnectionStatus, updateGroupSyncStatus } = require("./lib/admin_status.js");
const { getGroupSubject, isAuthorized, isCommandEnabled, isTrackableMessage, registerAccessMessage, setAccessSocket, syncGroupMetadata, syncGroupParticipants } = require("./lib/access.js");
const { invalidateAdministratorCache } = require("./lib/group_admin_auth.js");
const { initializeDatabases } = require("./lib/sqlite_db.js");
const { createSubbotManager, setSubbotManager } = require("./lib/subbot_manager.js");
const { prefix, owner, channel, bot } = process.env;

const msgRetryCounterCache = new NodeCache<any>()
const logger = P({ timestamp: () => `,"time":"${new Date().toJSON()}"` }, P.destination({ dest: './logs.txt', sync: false }))
logger.level = process.env.LOG_LEVEL || 'warn'

let commands: Map<string, { name: string, alias: string[], description: string }> = new Map()
let subbotManager: ReturnType<typeof createSubbotManager>;
let activeSocket: ReturnType<typeof makeWASocket> | undefined;
let isStartingSocket = false;
let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectAttempt = 0;

const scheduleSocketReconnect = () => {
	if (reconnectTimer) return;
	const delay = Math.min(1000 * 2 ** reconnectAttempt, 30000);
	reconnectAttempt += 1;
	logger.warn({ delay }, "Programando reconexión.");
	reconnectTimer = setTimeout(() => {
		reconnectTimer = undefined;
		if (activeSocket) return;
		if (isStartingSocket) {
			scheduleSocketReconnect();
			return;
		}
		void startSock();
	}, delay);
};

const loadCommands = async () => {
	const files = await fs.readdir(`./commands/`);
	let jsfile = files.filter((f) => f.split(".").pop() === "js");
	if (jsfile.length <= 0) {
		console.log("No se encontró ningún comando");
		return;
	}
	jsfile.forEach((f) => {
		let pull = require(`./commands/${f}`);
		commands.set((f.split(".")[0]), { "name": pull.config.name, "alias": pull.config.alias, "description": pull.config.description || "" })
	});
};

const getMessageBody = (message: any): any => {
	if (!message) return {};
	return message.viewOnceMessage?.message
		|| message.viewOnceMessageV2?.message
		|| message.viewOnceMessageV2Extension?.message
		|| message.ephemeralMessage?.message
		|| message.documentWithCaptionMessage?.message
		|| message;
};

const getTextFromMessage = (message: any): string => {
	const body = getMessageBody(message);
	return String(
		body.extendedTextMessage?.text
		|| body.conversation
		|| body.imageMessage?.caption
		|| body.videoMessage?.caption
		|| body.documentMessage?.caption
		|| "",
	).trim();
};

const processSubbotMessage = async (sock: ReturnType<typeof makeWASocket>, msg: any, session: any) => {
	if (msg.key.fromMe || !isTrackableMessage(msg)) return;
	const sender = msg.key.participant || msg.key.remoteJid || "desconocido";
	const messageType = Object.keys(msg.message || {})[0] || "desconocido";
	const subject = await getGroupSubject(msg.key.remoteJid) || msg.key.remoteJid || "desconocido";
	console.log(`Mensaje recibido | subbot=${session.id} | chat=${msg.key.remoteJid || "desconocido"} | subject=${subject} | pushName=${msg.pushName || "desconocido"} | remitente=${sender} | tipo=${messageType}`);
	await recordMessageMetric(msg);
	await registerAccessMessage(msg, sock);
	await processGroup(msg);

	const content = getTextFromMessage(msg.message);
	const commandPrefix = session.prefix || prefix || "!";
	if (!content.startsWith(commandPrefix) || content.length <= commandPrefix.length) return;

	const commandName = content.slice(commandPrefix.length).trim().split(/\s+/)[0].toLowerCase();
	const commandArgsText = content.slice(commandPrefix.length + commandName.length).trim();
	const quoted = getMessageBody(msg.message?.extendedTextMessage?.contextInfo?.quotedMessage);
	const quotedText = getTextFromMessage(quoted);
	const quotedMessage = quotedText ? quotedText.split(/\s+/) : undefined;
	let commandFile: string | undefined;
	for (const [file, command] of commands) {
		if (command.name === commandName || command.alias.includes(commandName)) {
			commandFile = file;
			break;
		}
	}
	if (!commandFile) return;
	const command = commands.get(commandFile);
	if (!subbotManager.isCommandSupported(command.name) || !await isCommandEnabled(command.name)) return;
	if (!await subbotManager.isCommandEnabled(session.id, command.name)) return;
	if (!await isAuthorized(msg, sock)) return;
	await recordCommandMetric(command.name, msg);
	try {
		const commandModule = require(`./commands/${commandFile}`);
		await commandModule.run(sock, msg, [commandArgsText.split(/\s+/), quotedMessage]);
	} catch (error) {
		logger.error({ err: error, subbot: session.id, command: command.name }, "No se pudo ejecutar un comando del subbot");
		await sock.sendMessage(msg.key.remoteJid, { text: "Ocurrió un error inesperado." }, { quoted: msg });
	}
};

subbotManager = createSubbotManager({
	onEvents: async (sock: ReturnType<typeof makeWASocket>, events: any, session: any) => {
		try {
			if (events["groups.upsert"]) {
				recordGroupEvent();
				for (const metadata of events["groups.upsert"]) await syncGroupMetadata(metadata);
			}
			if (events["connection.update"]?.connection === "open") {
				try {
					const groups = await sock.groupFetchAllParticipating();
					for (const metadata of Object.values(groups)) await syncGroupMetadata(metadata);
				} catch (error) {
					logger.error({ err: error, subbot: session.id }, "No se pudieron sincronizar los grupos del subbot");
				}
			}
			if (events["groups.update"]) {
				recordGroupEvent();
				for (const metadata of events["groups.update"]) await syncGroupMetadata(metadata, false);
			}
			if (events["group-participants.update"]) {
				recordGroupEvent();
				const { id, participants, action } = events["group-participants.update"];
				invalidateAdministratorCache();
				await syncGroupParticipants(id, participants, action);
			}
			const upsert = events["messages.upsert"];
			if (upsert && (upsert.type === "append" || upsert.type === "notify")) {
				for (const message of upsert.messages) {
					try {
						await processSubbotMessage(sock, message, session);
					} catch (error) {
						logger.error({ err: error, subbot: session?.id, chat: message.key?.remoteJid }, "No se pudo procesar un mensaje del subbot");
					}
				}
			}
		} catch (error) {
			logger.error({ err: error, subbot: session?.id }, "No se pudo procesar un evento del subbot");
		}
	},
});
setSubbotManager(subbotManager);

const startSock = async () => {
	if (isStartingSocket || activeSocket) return;
	isStartingSocket = true;
	try {
		const { state, saveCreds } = await useMultiFileAuthState('auth_info')
		const { version } = await fetchLatestBaileysVersion()

		const sock = makeWASocket({
			version,
			logger,
			auth: {
				creds: state.creds,
				keys: makeCacheableSignalKeyStore(state.keys, logger),
			},
			msgRetryCounterCache,
		});
		activeSocket = sock;
		setAccessSocket(sock);
		sock.ev.process(async (events) => {
			if (events['connection.update'] && activeSocket === sock) {
				const update = events['connection.update']
				const { connection, lastDisconnect } = update
				if (connection) {
					const disconnectCode = connection === 'close'
						? (lastDisconnect?.error as Boom)?.output?.statusCode
						: null;
					updateConnectionStatus(connection, disconnectCode);
				}
				if (connection === 'open') {
					if (reconnectTimer) {
						clearTimeout(reconnectTimer);
						reconnectTimer = undefined;
					}
					reconnectAttempt = 0;
					console.log("Cliente conectado.");
					try {
						const groups = await sock.groupFetchAllParticipating();
						for (const metadata of Object.values(groups)) {
							await syncGroupMetadata(metadata);
						}
						updateGroupSyncStatus({ groupCount: Object.keys(groups).length });
					} catch (error) {
						updateGroupSyncStatus({ error: String(error) });
						logger.error({ err: error }, 'No se pudieron sincronizar los grupos al conectar');
					}
				}
				if (connection === 'close') {
					activeSocket = undefined;
					setAccessSocket(null);
					const disconnectCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
					if (disconnectCode !== DisconnectReason.loggedOut) {
						console.warn(`Conexión de WhatsApp cerrada (código ${disconnectCode ?? "desconocido"}); se reintentará.`);
						scheduleSocketReconnect();
					} else {
						console.log('Conexion cerrada, sin sesion.')
					}
				}
			}

			if (events['call']) {
				const calls = events['call']
				for (const call of calls) {
					for (const call of events['call']) {
						if (call.status === "offer") {
							await sock.rejectCall(call.id, call.from);
						}
					}
				}
			}

			if (events["creds.update"]) {
				await saveCreds();
			}

			if (events["groups.upsert"]) {
				const groups = events["groups.upsert"];
				recordGroupEvent();
				for (const metadata of groups) {
					await syncGroupMetadata(metadata);
				}
				const [metadata] = groups;
				if (metadata) {
					await sock.sendMessage(metadata.id, {
						text: `Hola, soy un bot multipropósito.\nUsa !help para ver los comandos disponibles.\nCualquier duda o sugerencia será respondida en:\nWhatsApp: wa.me/+${owner}\nInstagram: https://www.instagram.com/cyopn_/\n*Nota importante*: El administrador del bot/número tendrá acceso a este chat.\nSigue el canal de información para estar al día de novedades y actualizaciones: ${channel}`,
					});
				}
			}

			if (events["groups.update"]) {
				recordGroupEvent();
				for (const metadata of events["groups.update"]) {
					await syncGroupMetadata(metadata, false);
				}
			}

			if (events["group-participants.update"]) {
				recordGroupEvent();
				const { id, participants, action } = events["group-participants.update"];
				invalidateAdministratorCache();
				await syncGroupParticipants(id, participants, action);
				try {
					await handleGroupParticipants(sock, { id, participants, action });
				} catch (error) {
					logger.error({ err: error, group: id, action }, "No se pudo procesar la bienvenida o despedida del grupo");
				}
			}

			if (events["messages.upsert"]) {
				const upsert = events["messages.upsert"];
				if (upsert.type === "append" || upsert.type === "notify") {
					for (const msg of upsert.messages) {
						if (msg.key.fromMe) continue;
						if (!isTrackableMessage(msg)) continue;
						const sender = msg.key.participant || msg.key.remoteJid || "desconocido";
						const chatType = msg.key.remoteJid?.endsWith("@g.us") ? "grupo" : "privado";
						const messageType = Object.keys(msg.message || {})[0] || "desconocido";
						const messageTimestamp = Number(msg.messageTimestamp);
						const sentAt = Number.isFinite(messageTimestamp) && messageTimestamp > 0
							? new Date(messageTimestamp * 1000).toLocaleString("es-MX", {
								timeZone: "America/Mexico_City",
								hour12: true,
							})
							: "desconocido";
						const receivedAt = new Date().toLocaleString("es-MX", {
							timeZone: "America/Mexico_City",
							hour12: true,
						});
						const subject = await getGroupSubject(msg.key.remoteJid) || msg.key.remoteJid || "desconocido";
						console.log(`Mensaje recibido | enviado=${sentAt} | recibido=${receivedAt} | chat=${chatType} | subject=${subject} | pushName=${msg.pushName || "desconocido"} | remitente=${sender} | tipo=${messageType}`);
						await recordMessageMetric(msg);
						await registerAccessMessage(msg, sock);
						try {
							if (await handleGroupMessage(sock, msg)) continue;
						} catch (error) {
							logger.error({ err: error, chat: msg.key.remoteJid }, "No se pudo aplicar la configuración anti-spam");
							continue;
						}
						await processGroup(msg);
						await msgStorage(msg);
						const message = msg.message?.viewOnceMessage?.message
							?.imageMessage?.caption
							? msg.message?.viewOnceMessage?.message
								?.imageMessage?.caption
							: msg.message?.viewOnceMessage?.message
								?.videoMessage?.caption
								? msg.message?.viewOnceMessage?.message
									?.videoMessage?.caption
								: msg.message?.viewOnceMessageV2?.message
									?.imageMessage?.caption
									? msg.message?.viewOnceMessageV2?.message
										?.imageMessage?.caption
									: msg.message?.viewOnceMessageV2?.message
										?.videoMessage?.caption
										? msg.message?.viewOnceMessageV2?.message
											?.videoMessage?.caption
										: msg.message?.extendedTextMessage?.text
											? msg.message?.extendedTextMessage?.text.trim()
											: msg.message?.conversation
												? msg.message?.conversation
												: msg.message?.imageMessage?.caption
													? msg.message?.imageMessage?.caption
													: msg.message?.videoMessage?.caption
														? msg.message?.videoMessage?.caption
														: "";
						const quotedM =
							msg.message?.extendedTextMessage?.contextInfo
								?.quotedMessage;
						const quotedMessage = quotedM?.viewOnceMessage?.message
							?.imageMessage?.caption
							? quotedM?.viewOnceMessage?.message?.imageMessage?.caption
								.trim()
								.split(" ")
							: quotedM?.viewOnceMessage?.message?.videoMessage
								?.caption
								? quotedM?.viewOnceMessage?.message?.videoMessage?.caption
									.trim()
									.split(" ")
								: quotedM?.viewOnceMessageV2?.message?.imageMessage
									?.caption
									? quotedM?.viewOnceMessageV2?.message?.imageMessage?.caption
										.trim()
										.split(" ")
									: quotedM?.viewOnceMessageV2?.message?.videoMessage
										?.caption
										? quotedM?.viewOnceMessageV2?.message?.videoMessage?.caption
											.trim()
											.split(" ")
										: quotedM?.extendedTextMessage?.text
											? quotedM?.extendedTextMessage?.text
												.trim()
												.split(" ")
											: quotedM?.conversation
												? quotedM?.conversation.trim().split(" ")
												: quotedM?.imageMessage?.caption
													? quotedM?.imageMessage?.caption.trim().split(" ")
													: msg.message?.videoMessage?.caption
														? msg.message?.videoMessage?.caption.trim().split(" ")
														: undefined;
						const normalizedMessage = message.trim();
						const isCommandMessage = (normalizedMessage.startsWith(prefix) || normalizedMessage.startsWith("chip")) && normalizedMessage.length > 1;
						await evalLevel(sock, msg, normalizedMessage)
						if (isCommandMessage) {
							const cmd = normalizedMessage.startsWith("chip") ? normalizedMessage.replace("chip ", "").split(" ").shift() : normalizedMessage.slice(prefix.length).trim().split(" ").shift().toLowerCase();
							const arg = normalizedMessage.replace("chip ", "").replace(cmd, "").slice(prefix.length).trim().split(" ")
							const args = [arg, quotedMessage];
							let cm: string = undefined
							for (let [key, value] of commands) {
								if (value.name === cmd) {
									cm = key
									break
								}
								if (value.alias.includes(cmd)) {
									cm = key
									break
								}
							}
							if (cm !== undefined) {
								if (!(await isCommandEnabled(commands.get(cm).name))) continue;
								if (!(await isAuthorized(msg, sock))) continue;
								console.log(`Procesando comando | comando=${commands.get(cm).name} | chat=${msg.key.remoteJid || "desconocido"}`);
								await recordCommandMetric(commands.get(cm).name, msg);
								const commFile = require(`./commands/${cm}`);
								try {
									commFile.run(sock, msg, args);
								} catch (e) {
									await sock.sendMessage(
										`${owner}@s.whatsapp.net`,
										{
											text: `Error al ejecutar ${commFile} - ${msg.key.remoteJid
												}\n ${String(e)}`,
										},
									);
									await sock.sendMessage(
										msg.key.remoteJid,
										{
											text: "Ocurrió un error inesperado.",
										},
										{ quoted: msg },
									);
								}
							}
						}
					}
				}
			}
		});
		if (!sock.authState.creds.registered) {
			await sleep(1000)
			const code = await sock.requestPairingCode(bot)
			console.log(`Codigo de verificacion: ${code}`)
		}
		return sock;
	} catch (error) {
		logger.error({ err: error }, "Error al iniciar el cliente.");
		if (activeSocket) {
			const failedSocket = activeSocket;
			activeSocket = undefined;
			setAccessSocket(null);
			try {
				failedSocket.end(error instanceof Error ? error : new Error(String(error)));
			} catch (closeError) {
				logger.warn({ err: closeError }, "No se pudo cerrar el socket fallido.");
			}
		}
		scheduleSocketReconnect();
	} finally {
		isStartingSocket = false;
	}
};

const startServices = async () => {
	await initializeDatabases();
	await loadCommands();
	createApp(commands, subbotManager).listen(process.env.port || 3000, () => {
		console.log(`Servidor Express corriendo en el puerto ${process.env.port || 3000}`);
	});
	await subbotManager.initialize();
	void startSock();
};

startServices().catch((error: unknown) => {
	logger.fatal({ err: error }, "No se pudieron inicializar las bases de datos");
	process.exit(1);
});