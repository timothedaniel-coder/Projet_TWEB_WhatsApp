const { ACTIONS, COMMANDS } = require('../common/protocol.js');

/**
 * Transforme une ligne saisie par l'utilisateur en objet requête du protocole.
 * Retourne null si la ligne est vide, ou lance une Error si la saisie est invalide.
 */
function parseCommand(line, username) {
    const text = (line || '').trim();
    if (!text) return null;

    // --- PARTIE 3 : Authentification & Historique ---
    if (text.startsWith(COMMANDS.REGISTER)) {
        const password = text.substring(COMMANDS.REGISTER.length).trim();
        if (!password) throw new Error('Format attendu: register;motdepasse');
        return { action: ACTIONS.REGISTER, sender: username, password };
    }

    if (text.startsWith(COMMANDS.LOGIN)) {
        const password = text.substring(COMMANDS.LOGIN.length).trim();
        if (!password) throw new Error('Format attendu: login;motdepasse');
        return { action: ACTIONS.LOGIN, sender: username, password };
    }

    if (text === COMMANDS.HISTORY) {
        return { action: ACTIONS.HISTORY, sender: username };
    }

    // --- PARTIE 1 : Messagerie de base ---
    if (text === COMMANDS.HELLO) {
        return { action: ACTIONS.HELLO, sender: username };
    }

    if (text.startsWith(COMMANDS.SEND)) {
        const parts = text.split(';');
        const dest = parts[1] ? parts[1].trim() : '';
        const msg = parts.slice(2).join(';');
        if (parts.length < 3 || !dest || !msg) {
            throw new Error('Format attendu: send;destinataire;message');
        }
        return { action: ACTIONS.SEND, sender: username, dest, msg };
    }

    if (text.startsWith(COMMANDS.BROADCAST)) {
        const message = text.substring(COMMANDS.BROADCAST.length);
        if (!message.trim()) throw new Error('Format attendu: b;message');
        return { action: ACTIONS.BROADCAST, sender: username, msg: message };
    }

    if (text === COMMANDS.LIST) {
        return { action: ACTIONS.LIST, sender: username };
    }

    if (text === COMMANDS.QUIT) {
        return { action: ACTIONS.QUIT, sender: username };
    }

    // --- PARTIE 2 & RÔLES : Groupes ---
    if (text.startsWith(COMMANDS.CREATE_GROUP)) {
        const group = text.substring(COMMANDS.CREATE_GROUP.length).trim();
        if (!group) throw new Error('Format attendu: cg;nomDuGroupe');
        return { action: ACTIONS.CREATE_GROUP, sender: username, group };
    }

    if (text === COMMANDS.GROUPS) {
        // Exception du protocole : utilise "name" au lieu de "sender"
        return { action: ACTIONS.LIST_GROUPS, name: username };
    }

    if (text.startsWith(COMMANDS.JOIN_GROUP)) {
        const group = text.substring(COMMANDS.JOIN_GROUP.length).trim();
        if (!group) throw new Error('Format attendu: join;nomDuGroupe');
        return { action: ACTIONS.JOIN_GROUP, sender: username, group };
    }

    if (text.startsWith(COMMANDS.GROUP_MEMBERS)) {
        const group = text.substring(COMMANDS.GROUP_MEMBERS.length).trim();
        if (!group) throw new Error('Format attendu: members;nomDuGroupe');
        return { action: ACTIONS.GROUP_MEMBERS, sender: username, group };
    }

    if (text.startsWith(COMMANDS.LEAVE_GROUP)) {
        const parts = text.split(';');
        const group = parts[1] ? parts[1].trim() : '';
        const newOwner = parts[2] ? parts[2].trim() : null;
        if (!group) {
            throw new Error('Format attendu: leave;groupe ou leave;groupe;nouveauProprio');
        }
        return newOwner
            ? { action: ACTIONS.LEAVE_GROUP, sender: username, group, newOwner }
            : { action: ACTIONS.LEAVE_GROUP, sender: username, group };
    }

    if (text.startsWith(COMMANDS.GROUP_BROADCAST)) {
        const parts = text.split(';');
        const group = parts[1] ? parts[1].trim() : '';
        const msg = parts.slice(2).join(';');
        if (parts.length < 3 || !group || !msg) {
            throw new Error('Format attendu: gbroadcast;groupe;message');
        }
        return { action: ACTIONS.GROUP_BROADCAST, sender: username, group, msg };
    }

    if (text.startsWith(COMMANDS.GROUP_MESSAGES)) {
        const group = text.substring(COMMANDS.GROUP_MESSAGES.length).trim();
        if (!group) throw new Error('Format attendu: msgs;nomDuGroupe');
        return { action: ACTIONS.GROUP_MESSAGES, sender: username, group };
    }

    if (text.startsWith(COMMANDS.INVITE)) {
        const parts = text.split(';');
        const group = parts[1] ? parts[1].trim() : '';
        const user = parts[2] ? parts[2].trim() : '';
        if (parts.length < 3 || !group || !user) {
            throw new Error('Format attendu: invite;groupe;pseudo');
        }
        return { action: ACTIONS.INVITE, sender: username, group, user };
    }

    if (text.startsWith(COMMANDS.KICK) || text.startsWith(COMMANDS.BAN) || text.startsWith(COMMANDS.UNBAN)) {
        const parts = text.split(';');
        const group = parts[1] ? parts[1].trim() : '';
        const user = parts[2] ? parts[2].trim() : '';
        if (parts.length < 3 || !group || !user) {
            throw new Error('Format attendu: action;groupe;pseudo');
        }
        const action = text.startsWith(COMMANDS.KICK) ? ACTIONS.KICK
            : text.startsWith(COMMANDS.BAN) ? ACTIONS.BAN : ACTIONS.UNBAN;
        return { action, sender: username, group, user };
    }

    if (text.startsWith(COMMANDS.PROMOTE) || text.startsWith(COMMANDS.DEMOTE) || text.startsWith(COMMANDS.TRANSFER)) {
        const parts = text.split(';');
        const group = parts[1] ? parts[1].trim() : '';
        const user = parts[2] ? parts[2].trim() : '';
        if (parts.length < 3 || !group || !user) {
            throw new Error('Format attendu: promote|demote|transfer;groupe;pseudo');
        }
        const action = text.startsWith(COMMANDS.PROMOTE) ? ACTIONS.PROMOTE
            : text.startsWith(COMMANDS.DEMOTE) ? ACTIONS.DEMOTE : ACTIONS.TRANSFER;
        return { action, sender: username, group, user };
    }

    if (text.startsWith(COMMANDS.STATES)) {
        const group = text.substring(COMMANDS.STATES.length).trim();
        if (!group) throw new Error('Format attendu: states;nomDuGroupe');
        return { action: ACTIONS.STATES, sender: username, group };
    }

    throw new Error(`Commande inconnue : ${text}`);
}

module.exports = { parseCommand };