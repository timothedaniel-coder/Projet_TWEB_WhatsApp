const util = require('util');
const net = require('net');
const { ACTIONS, createError } = require('../common/protocol.js');
const defaultDb = require('./database.js');
const { createAuthService } = require('./auth.js');
const { createGroupService } = require('./groups.js');
const { generateKeyPair, deriveSessionKeys, encryptMessage, decryptMessage } = require('../common/crypto.js');

const debug = util.debuglog('server');
const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1';

function createChatServer(db = defaultDb) {
    const connectedClients = new Map(); // pseudo -> socket

    function sendToSocket(socket, payloadObject) {
        if (socket.session && socket.session.keys) {
            const { encKey, macKey } = socket.session.keys;
            const encryptedJson = encryptMessage(payloadObject, encKey, macKey, socket.session.seqOut);
            socket.session.seqOut++;
            socket.write(encryptedJson + '\n');
        } else {
            socket.write(JSON.stringify(payloadObject) + '\n');
        }
    }

    function notifyMembers(members, payload, excludeUserName = null) {
        for (const member of members) {
            if (excludeUserName && member.name === excludeUserName) continue;
            const memberSocket = connectedClients.get(member.name);
            if (memberSocket) {
                sendToSocket(memberSocket, payload);
            }
        }
    }

    const authService = createAuthService(db);
    const groupService = createGroupService(db, {
        notify: (recipients, payload) => notifyMembers(recipients, payload)
    });

    function handleKeyExchange(msg, socket) {
        if (!msg.publicKey) {
            return socket.write(createError('invalid-key', 'Clé publique client manquante.'));
        }

        const serverKey = generateKeyPair();
        socket.session.ecdh = serverKey.ecdh;
        socket.session.keys = deriveSessionKeys(serverKey.ecdh, msg.publicKey);

        const response = {
            action: ACTIONS.SRV_KEY_EXCHANGE,
            publicKey: serverKey.publicKeyHex
        };
        socket.write(JSON.stringify(response) + '\n');
        debug('Handshake ECDH accompli avec succès.');
    }

    async function handleClientMessage(msg, socket) {
        const clientIdentity = socket.session.username || msg.sender || msg.name;
        debug(`Action chiffrée reçue : ${msg.action} par ${clientIdentity}`);

        try {
            switch (msg.action) {
                // --- PARTIE 3 : AUTHENTIFICATION ---
                case ACTIONS.REGISTER: {
                    const name = (msg.sender || msg.name || '').trim();
                    if (connectedClients.has(name)) {
                        sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-connected', msg: 'Compte déjà connecté ailleurs.' });
                        return;
                    }

                    const res = await authService.register({ name, password: msg.password }, socket.session);
                    if (!res.ok) {
                        const errorMsg = res.code === 'USER_EXISTS'
                            ? `Le nom d'utilisateur ${name} est déjà pris.`
                            : 'Nom d\'utilisateur ou mot de passe invalide.';
                        sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: res.code, msg: errorMsg });
                        return;
                    }

                    socket.session.user = res.user;
                    connectedClients.set(res.user.name, socket);

                    connectedClients.forEach((clientSocket, clientName) => {
                        if (clientName !== res.user.name) {
                            sendToSocket(clientSocket, { action: ACTIONS.SRV_JOINED, sender: 'serveur', user: res.user.name });
                        }
                    });

                    sendToSocket(socket, {
                        action: ACTIONS.SRV_AUTH_OK,
                        sender: 'serveur',
                        msg: `Compte ${res.user.name} créé avec succès.`
                    });
                    return;
                }

                case ACTIONS.LOGIN: {
                    const name = (msg.sender || msg.name || '').trim();
                    if (connectedClients.has(name)) {
                        sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-connected', msg: 'Compte déjà connecté ailleurs.' });
                        return;
                    }

                    const res = await authService.authenticate({ name, password: msg.password }, socket.session);
                    if (!res.ok) {
                        sendToSocket(socket, {
                            action: ACTIONS.SRV_ERROR,
                            code: res.code,
                            msg: 'Identifiants invalides.'
                        });
                        return;
                    }

                    const user = { id: socket.session.userId, name: socket.session.username };
                    socket.session.user = user;
                    connectedClients.set(user.name, socket);

                    connectedClients.forEach((clientSocket, clientName) => {
                        if (clientName !== user.name) {
                            sendToSocket(clientSocket, { action: ACTIONS.SRV_JOINED, sender: 'serveur', user: user.name });
                        }
                    });

                    sendToSocket(socket, {
                        action: ACTIONS.SRV_AUTH_OK,
                        sender: user.name,
                        msg: `Bienvenue ${user.name} !`
                    });
                    return;
                }

                case ACTIONS.HELLO: {
                    if (socket.session.user) {
                        sendToSocket(socket, {
                            action: ACTIONS.SRV_HELLO,
                            sender: socket.session.user.name,
                            msg: `Bonjour ${socket.session.user.name} !`
                        });
                    } else {
                        sendToSocket(socket, {
                            action: ACTIONS.SRV_ERROR,
                            code: 'auth-required',
                            msg: 'Utilisez client-login ou client-register.'
                        });
                    }
                    return;
                }
            }

            // Toutes les commandes suivantes exigent une session authentifiée
            // (ignore tout champ "sender" falsifié dans la requête)
            const currentUser = authService.resolveSessionActor(socket.session);

            switch (msg.action) {
                // --- HISTORIQUE ---
                case ACTIONS.HISTORY: {
                    const history = await db.getUserHistory(currentUser.id);
                    sendToSocket(socket, { action: ACTIONS.SRV_HISTORY, sender: 'serveur', history });
                    break;
                }

                // --- PARTIE 1 : MESSAGERIE DE BASE ---
                case ACTIONS.SEND: {
                    const destSocket = connectedClients.get(msg.dest);
                    if (!destSocket) {
                        return sendToSocket(socket, {
                            action: ACTIONS.SRV_ERROR,
                            code: 'recipient-not-found',
                            msg: `L'utilisateur ${msg.dest} n'est pas connecté.`
                        });
                    }
                    if (currentUser.name === msg.dest) {
                        return sendToSocket(socket, {
                            action: ACTIONS.SRV_ERROR,
                            code: 'recipient-is-self',
                            msg: 'Vous ne pouvez pas vous envoyer de message.'
                        });
                    }

                    sendToSocket(destSocket, { action: ACTIONS.SRV_SEND, sender: currentUser.name, dest: msg.dest, msg: msg.msg });
                    sendToSocket(socket, { action: ACTIONS.SRV_SEND_ACK, sender: 'serveur', dest: msg.dest });
                    await db.saveMessage(currentUser.id, 'private_sent', `À ${msg.dest}: ${msg.msg}`);
                    break;
                }

                case ACTIONS.BROADCAST: {
                    let count = 0;
                    connectedClients.forEach((clientSocket, clientName) => {
                        if (clientName !== currentUser.name) {
                            sendToSocket(clientSocket, { action: ACTIONS.SRV_BROADCAST, sender: currentUser.name, msg: msg.msg });
                            count++;
                        }
                    });
                    sendToSocket(socket, { action: ACTIONS.SRV_BROADCAST_ACK, sender: 'serveur', count });
                    await db.saveMessage(currentUser.id, 'broadcast', msg.msg);
                    break;
                }

                case ACTIONS.LIST: {
                    const users = Array.from(connectedClients.keys());
                    sendToSocket(socket, { action: ACTIONS.SRV_LIST, sender: 'serveur', clients: users });
                    break;
                }

                case ACTIONS.QUIT: {
                    sendToSocket(socket, { action: ACTIONS.SRV_QUIT, sender: 'serveur', msg: 'Déconnexion confirmée.' });
                    socket.end();
                    break;
                }

                // --- PARTIE 2 & RÔLES (délégué à groupService) ---
                case ACTIONS.CREATE_GROUP: {
                    const res = await groupService.create(msg.group, currentUser);
                    sendToSocket(socket, { action: 'server-cgroupe', sender: 'serveur', group: res.group, msg: res.msg });
                    break;
                }

                case ACTIONS.LIST_GROUPS: {
                    const groupNames = await groupService.list();
                    sendToSocket(socket, { action: 'server-groups', sender: 'serveur', groups: groupNames });
                    break;
                }

                case ACTIONS.JOIN_GROUP: {
                    await groupService.join(msg.group, currentUser);
                    break;
                }

                case ACTIONS.GROUP_MEMBERS: {
                    const members = await groupService.members(msg.group, currentUser);
                    sendToSocket(socket, { action: 'server-members', sender: 'serveur', group: msg.group, members });
                    break;
                }

                case ACTIONS.LEAVE_GROUP: {
                    const res = await groupService.leave(msg.group, currentUser, msg.newOwner || null);
                    const leavePayload = {
                        action: 'server-group-left',
                        sender: 'serveur',
                        group: msg.group,
                        user: currentUser.name,
                        reason: 'leave'
                    };

                    sendToSocket(socket, leavePayload);
                    notifyMembers(res.remaining, leavePayload);

                    if (res.deleted) {
                        sendToSocket(socket, {
                            action: ACTIONS.SRV_GROUP_DELETED,
                            sender: 'serveur',
                            group: msg.group,
                            msg: `Le groupe ${msg.group} a été supprimé car il ne contenait plus de membres.`
                        });
                    } else if (res.successor) {
                        const transferPayload = {
                            action: ACTIONS.SRV_OWNERSHIP_TRANSFERRED,
                            sender: 'serveur',
                            group: msg.group,
                            previousOwner: currentUser.name,
                            newOwner: res.successor,
                            automatic: res.automatic
                        };
                        sendToSocket(socket, transferPayload);
                        notifyMembers(res.remaining, transferPayload);
                    }
                    break;
                }

                case ACTIONS.GROUP_BROADCAST: {
                    const res = await groupService.broadcast(msg.group, currentUser, msg.msg);
                    const connectedCount = res.recipients.filter((m) => connectedClients.has(m.name)).length;
                    sendToSocket(socket, {
                        action: 'server-gbroadcast',
                        sender: 'serveur',
                        group: msg.group,
                        count: connectedCount
                    });
                    break;
                }

                case ACTIONS.GROUP_MESSAGES: {
                    const msgs = await groupService.messages(msg.group, currentUser);
                    sendToSocket(socket, { action: 'server-msgs', sender: 'serveur', group: msg.group, msgs });
                    break;
                }

                case ACTIONS.INVITE: {
                    const targetUser = await groupService.invite(msg.group, currentUser, msg.user);
                    const invitedSocket = connectedClients.get(targetUser.name);
                    if (invitedSocket) {
                        sendToSocket(invitedSocket, { action: 'server-invited', sender: currentUser.name, group: msg.group });
                    }
                    sendToSocket(socket, {
                        action: 'server-invite-ack',
                        sender: 'serveur',
                        msg: `Invitation envoyée à ${targetUser.name} pour le groupe ${msg.group}.`
                    });
                    break;
                }

                case ACTIONS.KICK: {
                    const { targetUser, remaining } = await groupService.kick(msg.group, currentUser, msg.user);
                    const kickedSocket = connectedClients.get(targetUser.name);
                    if (kickedSocket) {
                        sendToSocket(kickedSocket, { action: 'server-kicked', sender: currentUser.name, group: msg.group, reason: 'kick' });
                    }
                    notifyMembers(remaining, {
                        action: 'server-group-left',
                        sender: 'serveur',
                        group: msg.group,
                        user: targetUser.name,
                        reason: 'kick'
                    });
                    break;
                }

                case ACTIONS.BAN: {
                    const { targetUser, wasActive, remaining } = await groupService.ban(msg.group, currentUser, msg.user);
                    const bannedSocket = connectedClients.get(targetUser.name);
                    if (bannedSocket) {
                        sendToSocket(bannedSocket, { action: 'server-banned', sender: currentUser.name, group: msg.group, reason: 'ban' });
                    }
                    if (wasActive) {
                        notifyMembers(remaining, {
                            action: 'server-group-left',
                            sender: 'serveur',
                            group: msg.group,
                            user: targetUser.name,
                            reason: 'ban'
                        });
                    }
                    break;
                }

                case ACTIONS.UNBAN: {
                    const targetUser = await groupService.unban(msg.group, currentUser, msg.user);
                    const unbannedSocket = connectedClients.get(targetUser.name);
                    if (unbannedSocket) {
                        sendToSocket(unbannedSocket, { action: 'server-unbanned', sender: currentUser.name, group: msg.group });
                    }
                    sendToSocket(socket, {
                        action: 'server-unban-ack',
                        sender: 'serveur',
                        msg: `${targetUser.name} a été débanni du groupe ${msg.group}.`
                    });
                    break;
                }

                case ACTIONS.PROMOTE: {
                    const activeMembers = await groupService.promote(msg.group, currentUser, msg.user);
                    notifyMembers(activeMembers, {
                        action: ACTIONS.SRV_ROLE_UPDATED,
                        sender: currentUser.name,
                        group: msg.group,
                        user: msg.user,
                        role: 'admin'
                    });
                    break;
                }

                case ACTIONS.DEMOTE: {
                    const activeMembers = await groupService.demote(msg.group, currentUser, msg.user);
                    notifyMembers(activeMembers, {
                        action: ACTIONS.SRV_ROLE_UPDATED,
                        sender: currentUser.name,
                        group: msg.group,
                        user: msg.user,
                        role: 'member'
                    });
                    break;
                }

                case ACTIONS.TRANSFER: {
                    const activeMembers = await groupService.transfer(msg.group, currentUser, msg.user);
                    notifyMembers(activeMembers, {
                        action: ACTIONS.SRV_OWNERSHIP_TRANSFERRED,
                        sender: 'serveur',
                        group: msg.group,
                        previousOwner: currentUser.name,
                        newOwner: msg.user,
                        automatic: false
                    });
                    break;
                }

                case ACTIONS.STATES: {
                    const state = await groupService.states(msg.group, currentUser);
                    sendToSocket(socket, {
                        action: 'server-states',
                        sender: 'serveur',
                        group: msg.group,
                        owner: state.owner,
                        admins: state.admins,
                        members: state.members,
                        invited: state.invited,
                        banned: state.banned
                    });
                    break;
                }

                default:
                    sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'unknown-action', msg: 'Action non reconnue.' });
                    break;
            }
        } catch (err) {
            sendToSocket(socket, {
                action: ACTIONS.SRV_ERROR,
                code: err.code || 'server-error',
                msg: err.message
            });
        }
    }

    const server = net.createServer((socket) => {
        debug('CONNECTED from ' + socket.remoteAddress + ':' + socket.remotePort);

        socket.session = {
            ecdh: null,
            keys: null,
            seqIn: 0,
            seqOut: 0,
            userId: null,
            username: null,
            user: null
        };

        let buffer = '';

        socket.on('data', function (data) {
            buffer += data.toString();

            let boundary = buffer.indexOf('\n');
            while (boundary !== -1) {
                const messageStr = buffer.substring(0, boundary).trim();
                buffer = buffer.substring(boundary + 1);

                if (messageStr) {
                    try {
                        const msg = JSON.parse(messageStr);

                        if (msg.action === ACTIONS.KEY_EXCHANGE) {
                            handleKeyExchange(msg, socket);
                        } else if (socket.session.keys) {
                            const decryptedMsg = decryptMessage(
                                messageStr,
                                socket.session.keys.encKey,
                                socket.session.keys.macKey,
                                socket.session.seqIn
                            );
                            socket.session.seqIn++;
                            handleClientMessage(decryptedMsg, socket).catch((err) => {
                                console.error('[ERREUR CRITIQUE] handleClientMessage :', err);
                                sendToSocket(socket, {
                                    action: ACTIONS.SRV_ERROR,
                                    code: 'server-error',
                                    msg: 'Erreur interne du serveur.'
                                });
                            });
                        } else {
                            socket.write(createError('sec-error', 'Handshake cryptographique requis.'));
                        }
                    } catch (e) {
                        debug('Erreur de traitement :', e.message);
                        sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'invalid-msg', msg: e.message });
                    }
                }
                boundary = buffer.indexOf('\n');
            }
        });

        socket.on('close', () => {
            if (socket.session.user) {
                const userName = socket.session.user.name;
                connectedClients.delete(userName);
                debug(`Nettoyage : suppression de ${userName}`);

                connectedClients.forEach((otherSocket) => {
                    sendToSocket(otherSocket, { action: ACTIONS.SRV_LEFT, sender: 'serveur', user: userName });
                });
            }
        });

        socket.on('error', (err) => {
            debug(`Erreur réseau : ${err.message}`);
        });
    });

    return { server, connectedClients };
}

if (require.main === module) {
    defaultDb.initDatabase()
        .then(() => {
            console.log('Base de données initialisée avec succès.');
            const { server } = createChatServer(defaultDb);
            server.listen(PORT, HOST, () => {
                console.log(`Serveur démarré sur ${HOST}:${PORT}`);
            });
        })
        .catch((err) => {
            console.error('Erreur lors de l\'initialisation de la BDD :', err);
        });
}

module.exports = { createChatServer };