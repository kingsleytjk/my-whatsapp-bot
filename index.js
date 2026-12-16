const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const axios = require('axios');
const pino = require('pino');
const fs = require('fs');

// 1. PUT YOUR SECONDARY BOT NUMBER HERE (country code + number, no '+' or spaces)
const BOT_PHONE_NUMBER = '6592036057';

// 2. PUT FULL ADMIN NUMBERS HERE (Can use ?mod, ?trust, ?untrust, ?warn, ?tagall)
const ADMINS = [
    '6580420448', // Your main WhatsApp number
    '6583334444'  // Co-admin's number (optional)
];

const WARN_LIMIT = 3;
const WARNS_FILE = './warnings.json';
const SETTINGS_FILE = './settings.json';
const ROLES_FILE = './roles.json';

let warnings = fs.existsSync(WARNS_FILE) ? JSON.parse(fs.readFileSync(WARNS_FILE, 'utf8')) : {};
let settings = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
let roles = fs.existsSync(ROLES_FILE) ? JSON.parse(fs.readFileSync(ROLES_FILE, 'utf8')) : { trusted: [] };

function saveAll() {
    fs.writeFileSync(WARNS_FILE, JSON.stringify(warnings, null, 2));
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
    fs.writeFileSync(ROLES_FILE, JSON.stringify(roles, null, 2));
}

function getCleanId(jid) {
    return jid.split('@').at(0).split(':').at(0);
}

function isAdmin(senderJid) {
    return ADMINS.includes(getCleanId(senderJid));
}

function isTrusted(senderJid) {
    const id = getCleanId(senderJid);
    return isAdmin(senderJid) || roles.trusted.includes(id);
}

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info');
    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false
    });

    sock.ev.on('creds.update', saveCreds);

    if (!sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const code = await sock.requestPairingCode(BOT_PHONE_NUMBER);
                console.log('====================================');
                console.log('YOUR WHATSAPP PAIRING CODE:', code);
                console.log('====================================');
            } catch (err) {
                console.log('Error getting pairing code:', err);
            }
        }, 3000);
    }

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) startBot();
        } else if (connection === 'open') {
            console.log('Bot connected and ready!');
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages.at(0);
        if (!msg.message || msg.key.fromMe) return;

        const chatId = msg.key.remoteJid;
        const isGroup = chatId.endsWith('@g.us');
        const sender = msg.key.participant || msg.key.remoteJid;
        const text = (msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim();

        if (!settings[chatId]) {
            settings[chatId] = { disablelinking: false, trustedonly: false };
        }

        if (isGroup && settings[chatId].disablelinking && !isTrusted(sender) && /https?:\/\/|www\./i.test(text)) {
            return sock.sendMessage(chatId, { delete: msg.key });
        }

        const isPublicCmd = text === '?help' || text === '?ping' || text.startsWith('?wiki ') || text.startsWith('?warnings');
        if (isGroup && settings[chatId].trustedonly && isPublicCmd && !isTrusted(sender)) {
            return;
        }

        if (text === '?help') {
            await sock.sendMessage(chatId, {
                text: '*Bot Commands:*\n' +
                      '?wiki <topic> - Search Wikipedia\n' +
                      '?ping - Check if bot is alive\n' +
                      '?warnings @user - Check warning count\n' +
                      '?myid - Show your ID\n\n' +
                      '*Trusted & Admin Commands:*\n' +
                      '?warn @user [reason]\n' +
                      '?unwarn @user\n' +
                      '?tagall\n\n' +
                      '*Admin Only Commands:*\n' +
                      '?mod <setting> <true|false>\n' +
                      '?trust @user\n' +
                      '?untrust @user'
            }, { quoted: msg });
        }

        if (text === '?ping') {
            await sock.sendMessage(chatId, { text: 'Pong! Bot is online.' }, { quoted: msg });
        }

        if (text === '?myid') {
            await sock.sendMessage(chatId, { text: `Your ID: \`${getCleanId(sender)}\`` }, { quoted: msg });
        }

        if (text.startsWith('?wiki ')) {
            const query = text.slice(6).trim();
            try {
                const wikiUrl = 'https://wikipedia.org' + encodeURIComponent(query);
                const res = await axios.get(wikiUrl);
                await sock.sendMessage(chatId, {
                    text: `*${res.data.title}*\n\n${res.data.extract}`
                }, { quoted: msg });
            } catch {
                await sock.sendMessage(chatId, { text: 'Wikipedia topic not found.' }, { quoted: msg });
            }
        }

        if (isGroup && text.startsWith('?warnings')) {
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
            const target = mentioned.at(0) || sender;
            const count = warnings[chatId]?.[target] || 0;
            await sock.sendMessage(chatId, {
                text: `@${getCleanId(target)} currently has *${count}/${WARN_LIMIT}* warnings.`,
                mentions: [target]
            }, { quoted: msg });
        }

        if (isGroup && (text.startsWith('?warn ') || text.startsWith('?unwarn ') || text === '?tagall')) {
            if (!isTrusted(sender)) {
                return sock.sendMessage(chatId, { text: '⛔ Trusted or Admin role required.' }, { quoted: msg });
            }

            if (text.startsWith('?warn ') && !text.startsWith('?warnings')) {
                const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
                if (mentioned.length === 0) return sock.sendMessage(chatId, { text: 'Tag someone: ?warn @name' }, { quoted: msg });

                const target = mentioned.at(0);
                if (isAdmin(target)) {
                    return sock.sendMessage(chatId, { text: '⛔ You cannot warn a bot Admin.' }, { quoted: msg });
                }

                const targetNum = getCleanId(target);
                const reason = text.replace(/^\?warn\s+@\d+\s*/i, '').trim() || 'No reason provided';

                if (!warnings[chatId]) warnings[chatId] = {};
                warnings[chatId][target] = (warnings[chatId][target] || 0) + 1;
                saveAll();

                const count = warnings[chatId][target];
                if (count >= WARN_LIMIT) {
                    await sock.sendMessage(chatId, {
                        text: `⚠️ @${targetNum} reached ${count}/${WARN_LIMIT} warnings! Removing...`,
                        mentions: [target]
                    });
                    try {
                        await sock.groupParticipantsUpdate(chatId, [target], 'remove');
                        warnings[chatId][target] = 0;
                        saveAll();
                    } catch {
                        await sock.sendMessage(chatId, { text: 'Make sure the bot is a Group Admin to kick members.' });
                    }
                } else {
                    await sock.sendMessage(chatId, {
                        text: `⚠️ *@${targetNum}* has been warned (${count}/${WARN_LIMIT} times).\n*Reason:* ${reason}`,
                        mentions: [target]
                    }, { quoted: msg });
                }
            }

            if (text.startsWith('?unwarn ')) {
                const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
                if (mentioned.length === 0) return sock.sendMessage(chatId, { text: 'Tag someone: ?unwarn @name' }, { quoted: msg });
                const target = mentioned.at(0);
                if (warnings[chatId]) warnings[chatId][target] = 0;
                saveAll();
                await sock.sendMessage(chatId, { text: `✅ Warnings cleared for @${getCleanId(target)}.`, mentions: [target] }, { quoted: msg });
            }

            if (text === '?tagall') {
                const groupMetadata = await sock.groupMetadata(chatId);
                const mentions = groupMetadata.participants.map(p => p.id);
                const mentionText = groupMetadata.participants.map(p => `@${getCleanId(p.id)}`).join(' ');
                await sock.sendMessage(chatId, { text: `*Attention Everyone:*\n\n${mentionText}`, mentions }, { quoted: msg });
            }
        }

        if (isGroup && (text === '?mod' || text.startsWith('?mod ') || text.startsWith('?trust ') || text.startsWith('?untrust '))) {
            if (!isAdmin(sender)) {
                return sock.sendMessage(chatId, { text: '⛔ Admin only command.' }, { quoted: msg });
            }

            if (text.startsWith('?trust ')) {
                const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid || [];
                if (mentioned.length === 0) return sock.sendMessage(chatId, { text: 'Tag someone: ?trust @name' }, { quoted: msg });
                const target = mentioned.at(0);
                const targetId = getCleanId(target);
                if (!roles.trusted.includes(targetId)) {
                    roles.trusted.push(targetId);
                    saveAll();
                }
                return sock.sendMessage(chatId, { text: `✅ @${targetId} is now a *Trusted* user.`, mentions: [target] }, { quoted: msg });
            }

