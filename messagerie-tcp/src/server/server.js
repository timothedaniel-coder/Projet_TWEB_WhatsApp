const util = require('util');
const net = require('net');
const { ACTIONS, createError } = require('../common/protocol.js');
const {
    initDatabase,
    findUserByName,
    saveMessage,
    getUserHistory,
    getGroupMessages,
    createGroup,
    findGroupByName,
    getAllGroups,
    deleteGroup,
    getGroupMember,
    getActiveGroupMembers,
    getGroupState,
    upsertGroupMember,
    updateGroupMemberRole,
    removeGroupMember,
    transferGroupOwnership
} = require('./database.js');
const { register, login } = require('./auth.js');
const { generateKeyPair, deriveSessionKeys, encryptMessage, decryptMessage } = require('../common/crypto.js');

const debug = util.debuglog('server');
const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1';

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

const server = net.createServer((socket) => {
    debug('CONNECTED from ' + socket.remoteAddress + ':' + socket.remotePort);

    socket.session = {
        ecdh: null,
        keys: null,
        seqIn: 0,
        seqOut: 0,
        user: null
    };

    let buffer = '';

    socket.on('data', function(data) {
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
                            sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'server-error', msg: 'Erreur interne du serveur.' });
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
    const clientIdentity = socket.session.user ? socket.session.user.name : (msg.sender || msg.name);
    debug(`Action chiffrée reçue : ${msg.action} par ${clientIdentity}`);

    const publicActions = [ACTIONS.REGISTER, ACTIONS.LOGIN, ACTIONS.HELLO];
    if (!publicActions.includes(msg.action) && !socket.session.user) {
        sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-authenticated', msg: 'Veuillez vous connecter avec register ou login d\'abord.' });
        return;
    }

    const currentUser = socket.session.user;

    switch (msg.action) {
        // --- PARTIE 3 : AUTHENTIFICATION & HISTORIQUE ---
        case ACTIONS.REGISTER: {
            try {
                const newUser = await register(msg.sender, msg.password);
                socket.session.user = newUser;
                connectedClients.set(newUser.name, socket);

                connectedClients.forEach((clientSocket, name) => {
                    if (name !== newUser.name) {
                        sendToSocket(clientSocket, { action: ACTIONS.SRV_JOINED, sender: 'serveur', user: newUser.name });
                    }
                });

                sendToSocket(socket, { action: ACTIONS.SRV_AUTH_OK, sender: 'serveur', msg: `Compte ${newUser.name} créé avec succès.` });
            } catch (err) {
                sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: err.code || 'reg-failed', msg: err.message });
            }
            break;
        }

        case ACTIONS.LOGIN: {
            try {
                const user = await login(msg.sender, msg.password);

                if (connectedClients.has(user.name)) {
                    sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-connected', msg: 'Compte déjà connecté ailleurs.' });
                    return;
                }

                socket.session.user = user;
                connectedClients.set(user.name, socket);

                connectedClients.forEach((clientSocket, name) => {
                    if (name !== user.name) {
                        sendToSocket(clientSocket, { action: ACTIONS.SRV_JOINED, sender: 'serveur', user: user.name });
                    }
                });

                sendToSocket(socket, { action: ACTIONS.SRV_AUTH_OK, sender: user.name, msg: `Bienvenue ${user.name} !` });
            } catch (err) {
                sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: err.code || 'auth-failed', msg: err.message });
            }
            break;
        }

        case ACTIONS.HISTORY: {
            try {
                const history = await getUserHistory(currentUser.id);
                sendToSocket(socket, { action: ACTIONS.SRV_HISTORY, sender: 'serveur', history });
            } catch (err) {
                sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'db-error', msg: err.message });
            }
            break;
        }

        // --- PARTIE 1 : MESSAGERIE DE BASE ---
        case ACTIONS.HELLO: {
            if (currentUser) {
                sendToSocket(socket, { action: ACTIONS.SRV_HELLO, sender: currentUser.name, msg: `Bonjour ${currentUser.name} !` });
            } else {
                sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'auth-required', msg: 'Utilisez client-login ou client-register.' });
            }
            break;
        }

        case ACTIONS.SEND: {
            const destSocket = connectedClients.get(msg.dest);
            if (!destSocket) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'recipient-not-found', msg: `L'utilisateur ${msg.dest} n'est pas connecté.` });
            }
            if (currentUser.name === msg.dest) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'recipient-is-self', msg: 'Vous ne pouvez pas vous envoyer de message.' });
            }

            sendToSocket(destSocket, { action: ACTIONS.SRV_SEND, sender: currentUser.name, dest: msg.dest, msg: msg.msg });
            sendToSocket(socket, { action: ACTIONS.SRV_SEND_ACK, sender: 'serveur', dest: msg.dest });
            await saveMessage(currentUser.id, 'private_sent', `À ${msg.dest}: ${msg.msg}`);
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
            await saveMessage(currentUser.id, 'broadcast', msg.msg);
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

        // --- PARTIE 2 + PERSISTANCE SQLITE & RÔLES ---
        case ACTIONS.CREATE_GROUP: {
            if (!msg.group || typeof msg.group !== 'string') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'invalid-message', msg: 'Nom de groupe invalide.' });
            }
            const existing = await findGroupByName(msg.group);
            if (existing) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-exists', msg: `Le groupe ${msg.group} existe déjà.` });
            }

            await createGroup(msg.group, currentUser.id);
            sendToSocket(socket, { action: 'server-cgroupe', sender: 'serveur', group: msg.group, msg: `Groupe ${msg.group} créé avec succès.` });
            break;
        }

        case ACTIONS.LIST_GROUPS: {
            const groupNames = await getAllGroups();
            sendToSocket(socket, { action: 'server-groups', sender: 'serveur', groups: groupNames });
            break;
        }

        case ACTIONS.JOIN_GROUP: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const membership = await getGroupMember(group.id, currentUser.id);
            if (membership && membership.status === 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-member', msg: 'Déjà membre.' });
            if (membership && membership.status === 'banned') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'banned', msg: 'Vous êtes banni de ce groupe.' });
            if (!membership || membership.status !== 'invited') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-invited', msg: 'Vous n\'êtes pas invité dans ce groupe.' });

            await upsertGroupMember(group.id, currentUser.id, 'member', 'active', Date.now());
            const activeMembers = await getActiveGroupMembers(group.id);
            notifyMembers(activeMembers, { action: 'server-group-joined', sender: 'serveur', group: group.name, user: currentUser.name });
            break;
        }

        case ACTIONS.GROUP_MEMBERS: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: 'Vous n\'êtes pas membre.' });

            const activeMembers = await getActiveGroupMembers(group.id);
            sendToSocket(socket, { action: 'server-members', sender: 'serveur', group: group.name, members: activeMembers.map((m) => m.name) });
            break;
        }

        case ACTIONS.LEAVE_GROUP: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: 'Vous n\'êtes pas membre.' });

            if (actor.role !== 'owner') {
                await removeGroupMember(group.id, currentUser.id);
                const remaining = await getActiveGroupMembers(group.id);
                const leavePayload = { action: 'server-group-left', sender: 'serveur', group: group.name, user: currentUser.name, reason: 'leave' };
                sendToSocket(socket, leavePayload);
                notifyMembers(remaining, leavePayload);
                break;
            }

            // Cas du propriétaire qui quitte le groupe
            const allActive = await getActiveGroupMembers(group.id);
            const remaining = allActive.filter((m) => m.user_id !== currentUser.id);

            if (remaining.length === 0) {
                await deleteGroup(group.id);
                sendToSocket(socket, { action: 'server-group-left', sender: 'serveur', group: group.name, user: currentUser.name, reason: 'leave' });
                sendToSocket(socket, { action: ACTIONS.SRV_GROUP_DELETED, sender: 'serveur', group: group.name, msg: `Le groupe ${group.name} a été supprimé car il ne contenait plus de membres.` });
                break;
            }

            let successor = null;
            if (msg.newOwner) {
                successor = remaining.find((m) => m.name === msg.newOwner);
                if (!successor) {
                    return sendToSocket(socket, {
                        action: ACTIONS.SRV_ERROR,
                        code: 'invalid-successor',
                        msg: `${msg.newOwner} n'est pas un membre actif du groupe.`
                    });
                }
            } else {
                // Membre actif le plus ancien (trié par joined_at ASC)
                successor = remaining[0];
            }

            await transferGroupOwnership(group.id, currentUser.id, successor.user_id, true);

            const leavePayload = { action: 'server-group-left', sender: 'serveur', group: group.name, user: currentUser.name, reason: 'leave' };
            const transferPayload = {
                action: ACTIONS.SRV_OWNERSHIP_TRANSFERRED,
                sender: 'serveur',
                group: group.name,
                previousOwner: currentUser.name,
                newOwner: successor.name,
                automatic: !msg.newOwner
            };

            sendToSocket(socket, leavePayload);
            sendToSocket(socket, transferPayload);
            notifyMembers(remaining, leavePayload);
            notifyMembers(remaining, transferPayload);
            break;
        }

        case ACTIONS.GROUP_BROADCAST: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: 'Vous n\'êtes pas membre de ce groupe.' });

            await saveMessage(currentUser.id, 'group', msg.msg, group.id);

            const activeMembers = await getActiveGroupMembers(group.id);
            let groupCount = 0;
            for (const member of activeMembers) {
                if (member.name !== currentUser.name) {
                    const memberSocket = connectedClients.get(member.name);
                    if (memberSocket) {
                        sendToSocket(memberSocket, { action: 'server-gmessage', sender: currentUser.name, group: group.name, msg: msg.msg });
                        groupCount++;
                    }
                }
            }
            sendToSocket(socket, { action: 'server-gbroadcast', sender: 'serveur', group: group.name, count: groupCount });
            break;
        }

        case ACTIONS.GROUP_MESSAGES: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: 'Vous n\'êtes pas membre.' });

            const msgs = await getGroupMessages(group.id);
            sendToSocket(socket, { action: 'server-msgs', sender: 'serveur', group: group.name, msgs });
            break;
        }

        case ACTIONS.INVITE: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-authorized', msg: 'Seuls le propriétaire et les admins peuvent inviter.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (targetMember && targetMember.status === 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-member', msg: `${msg.user} est déjà membre.` });
            if (targetMember && targetMember.status === 'banned') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'banned', msg: `${msg.user} est banni de ce groupe.` });

            await upsertGroupMember(group.id, targetUser.id, 'member', 'invited', null);
            const invitedSocket = connectedClients.get(targetUser.name);
            if (invitedSocket) {
                sendToSocket(invitedSocket, { action: 'server-invited', sender: currentUser.name, group: group.name });
            }
            sendToSocket(socket, { action: 'server-invite-ack', sender: 'serveur', msg: `Invitation envoyée à ${targetUser.name} pour le groupe ${group.name}.` });
            break;
        }

        case ACTIONS.KICK: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-authorized', msg: 'Seuls le propriétaire et les admins peuvent expulser.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });
            if (targetUser.id === currentUser.id) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'invalid-target', msg: 'Utilisez leave; pour quitter le groupe.' });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: `${msg.user} n'est pas membre.` });

            if (targetMember.role === 'owner' || (actor.role === 'admin' && targetMember.role === 'admin')) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'forbidden', msg: 'Vous n\'avez pas les droits pour expulser cet utilisateur.' });
            }

            await removeGroupMember(group.id, targetUser.id);

            const kickedSocket = connectedClients.get(targetUser.name);
            if (kickedSocket) sendToSocket(kickedSocket, { action: 'server-kicked', sender: currentUser.name, group: group.name, reason: 'kick' });

            const remaining = await getActiveGroupMembers(group.id);
            notifyMembers(remaining, { action: 'server-group-left', sender: 'serveur', group: group.name, user: targetUser.name, reason: 'kick' });
            break;
        }

        case ACTIONS.BAN: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-authorized', msg: 'Seuls le propriétaire et les admins peuvent bannir.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });
            if (targetUser.id === currentUser.id) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'invalid-target', msg: 'Vous ne pouvez pas vous bannir vous-même.' });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            const wasActive = targetMember && targetMember.status === 'active';

            if (targetMember && (targetMember.role === 'owner' || (actor.role === 'admin' && targetMember.role === 'admin'))) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'forbidden', msg: 'Vous n\'avez pas les droits pour bannir cet utilisateur.' });
            }

            await upsertGroupMember(group.id, targetUser.id, 'member', 'banned', null);

            const bannedSocket = connectedClients.get(targetUser.name);
            if (bannedSocket) sendToSocket(bannedSocket, { action: 'server-banned', sender: currentUser.name, group: group.name, reason: 'ban' });

            if (wasActive) {
                const remaining = await getActiveGroupMembers(group.id);
                notifyMembers(remaining, { action: 'server-group-left', sender: 'serveur', group: group.name, user: targetUser.name, reason: 'ban' });
            }
            break;
        }

        case ACTIONS.UNBAN: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-authorized', msg: 'Seuls le propriétaire et les admins peuvent débannir.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'banned') {
                return sendToSocket(socket, {
                    action: ACTIONS.SRV_ERROR,
                    code: 'not-banned',
                    msg: `${targetUser.name} n'est pas banni de ce groupe.`
                });
            }
await removeGroupMember(group.id, targetUser.id);

            const unbannedSocket = connectedClients.get(targetUser.name);
            if (unbannedSocket) sendToSocket(unbannedSocket, { action: 'server-unbanned', sender: currentUser.name, group: group.name });
            sendToSocket(socket, { action: 'server-unban-ack', sender: 'serveur', msg: `${targetUser.name} a été débanni du groupe ${group.name}.` });
            break;
        }

        case ACTIONS.PROMOTE: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-owner', msg: 'Seul le propriétaire peut promouvoir un admin.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: `${msg.user} n'est pas membre actif du groupe.` });
            if (targetMember.role === 'owner' || targetMember.role === 'admin') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-privileged', msg: `${msg.user} est déjà ${targetMember.role}.` });
            }

            await updateGroupMemberRole(group.id, targetUser.id, 'admin');
            const activeMembers = await getActiveGroupMembers(group.id);
            notifyMembers(activeMembers, {
                action: ACTIONS.SRV_ROLE_UPDATED,
                sender: currentUser.name,
                group: group.name,
                user: targetUser.name,
                role: 'admin'
            });
            break;
        }

        case ACTIONS.DEMOTE: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-owner', msg: 'Seul le propriétaire peut rétrograder un admin.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active' || targetMember.role !== 'admin') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-admin', msg: `${msg.user} n'est pas admin dans ce groupe.` });
            }

            await updateGroupMemberRole(group.id, targetUser.id, 'member');
            const activeMembers = await getActiveGroupMembers(group.id);
            notifyMembers(activeMembers, {
                action: ACTIONS.SRV_ROLE_UPDATED,
                sender: currentUser.name,
                group: group.name,
                user: targetUser.name,
                role: 'member'
            });
            break;
        }

        case ACTIONS.TRANSFER: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-owner', msg: 'Seul le propriétaire peut transférer la propriété.' });
            }

            const targetUser = await findUserByName(msg.user);
            if (!targetUser) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'user-not-found', msg: `Utilisateur ${msg.user} introuvable.` });
            if (targetUser.id === currentUser.id) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'already-owner', msg: 'Vous êtes déjà le propriétaire.' });

            const targetMember = await getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') {
                return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: `${msg.user} doit être membre actif du groupe.` });
            }

            await transferGroupOwnership(group.id, currentUser.id, targetUser.id, false);
            const activeMembers = await getActiveGroupMembers(group.id);
            notifyMembers(activeMembers, {
                action: ACTIONS.SRV_OWNERSHIP_TRANSFERRED,
                sender: 'serveur',
                group: group.name,
                previousOwner: currentUser.name,
                newOwner: targetUser.name,
                automatic: false
            });
            break;
        }

        case ACTIONS.STATES: {
            const group = await findGroupByName(msg.group);
            if (!group) return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'group-not-found', msg: 'Groupe introuvable.' });

            const actor = await getGroupMember(group.id, currentUser.id);
            if (!actor || actor.status !== 'active') return sendToSocket(socket, { action: ACTIONS.SRV_ERROR, code: 'not-member', msg: 'Vous n\'êtes pas membre.' });

            const state = await getGroupState(group.id);
            sendToSocket(socket, {
                action: 'server-states',
                sender: 'serveur',
                group: group.name,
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
}

initDatabase()
  .then(() => {
    console.log('Base de données initialisée avec succès.');
    server.listen(PORT, HOST, () => {
      console.log(`Serveur démarré sur ${HOST}:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Erreur lors de l\'initialisation de la BDD :', err);
  });