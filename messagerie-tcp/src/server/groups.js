function serviceError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function createGroupService(db, hooks = {}) {
    const service = {
        async isBanned(groupId, userId) {
            const membership = await db.getGroupMember(groupId, userId);
            return Boolean(membership && membership.status === 'banned');
        },

        notify(recipients, payload) {
            if (typeof hooks.notify === 'function') {
                hooks.notify(recipients, payload);
            }
        },

        async create(groupName, creatorUser) {
            if (!groupName || typeof groupName !== 'string' || !groupName.trim()) {
                throw serviceError('invalid-message', 'Nom de groupe invalide.');
            }
            const existing = await db.findGroupByName(groupName);
            if (existing) {
                throw serviceError('already-exists', `Le groupe ${groupName} existe déjà.`);
            }
            await db.createGroup(groupName, creatorUser.id);
            return { group: groupName, msg: `Groupe ${groupName} créé avec succès.` };
        },

        async list() {
            return db.getAllGroups();
        },

        async join(groupName, user) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const membership = await db.getGroupMember(group.id, user.id);
            if (membership && membership.status === 'active') {
                throw serviceError('already-member', 'Déjà membre.');
            }
            if (await service.isBanned(group.id, user.id)) {
                throw serviceError('banned', 'Vous êtes banni de ce groupe.');
            }
            if (!membership || membership.status !== 'invited') {
                throw serviceError('not-invited', 'Vous n\'êtes pas invité dans ce groupe.');
            }

            await db.upsertGroupMember(group.id, user.id, 'member', 'active', Date.now());
            const activeMembers = await db.getActiveGroupMembers(group.id);
            service.notify(activeMembers, {
                action: 'server-group-joined',
                sender: 'serveur',
                group: group.name,
                user: user.name
            });
            return activeMembers;
        },

        async members(groupName, actorUser) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active') {
                throw serviceError('not-member', 'Vous n\'êtes pas membre.');
            }

            const activeMembers = await db.getActiveGroupMembers(group.id);
            return activeMembers.map((m) => m.name);
        },

        async states(groupName, actorUser) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active') {
                throw serviceError('not-member', 'Vous n\'êtes pas membre.');
            }

            return db.getGroupState(group.id);
        },

        async broadcast(groupName, actorUser, msgText) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active') {
                throw serviceError('not-member', 'Vous n\'êtes pas membre de ce groupe.');
            }

            await db.saveMessage(actorUser.id, 'group', msgText, group.id);
            const activeMembers = await db.getActiveGroupMembers(group.id);
            const recipients = activeMembers.filter((m) => m.name !== actorUser.name);

            service.notify(recipients, {
                action: 'server-gmessage',
                sender: actorUser.name,
                group: group.name,
                msg: msgText
            });

            return { count: recipients.length, recipients };
        },

        async messages(groupName, actorUser) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active') {
                throw serviceError('not-member', 'Vous n\'êtes pas membre.');
            }

            return db.getGroupMessages(group.id);
        },

        async invite(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                throw serviceError('not-authorized', 'Seuls le propriétaire et les admins peuvent inviter.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (targetMember && targetMember.status === 'active') {
                throw serviceError('already-member', `${targetUsername} est déjà membre.`);
            }
            if (targetMember && targetMember.status === 'banned') {
                throw serviceError('banned', `${targetUsername} est banni de ce groupe.`);
            }

            await db.upsertGroupMember(group.id, targetUser.id, 'member', 'invited', null);
            return targetUser;
        },

        async kick(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                throw serviceError('not-authorized', 'Seuls le propriétaire et les admins peuvent expulser.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }
            if (targetUser.id === actorUser.id) {
                throw serviceError('invalid-target', 'Utilisez leave; pour quitter le groupe.');
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') {
                throw serviceError('not-member', `${targetUsername} n'est pas membre.`);
            }
            if (targetMember.role === 'owner' || (actor.role === 'admin' && targetMember.role === 'admin')) {
                throw serviceError('forbidden', 'Vous n\'avez pas les droits pour expulser cet utilisateur.');
            }

            await db.removeGroupMember(group.id, targetUser.id);
            const remaining = await db.getActiveGroupMembers(group.id);
            return { targetUser, remaining };
        },

        async ban(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                throw serviceError('not-authorized', 'Seuls le propriétaire et les admins peuvent bannir.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }
            if (targetUser.id === actorUser.id) {
                throw serviceError('invalid-target', 'Vous ne pouvez pas vous bannir vous-même.');
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            const wasActive = Boolean(targetMember && targetMember.status === 'active');

            if (targetMember && (targetMember.role === 'owner' || (actor.role === 'admin' && targetMember.role === 'admin'))) {
                throw serviceError('forbidden', 'Vous n\'avez pas les droits pour bannir cet utilisateur.');
            }

            await db.upsertGroupMember(group.id, targetUser.id, 'member', 'banned', null);
            const remaining = wasActive ? await db.getActiveGroupMembers(group.id) : [];
            return { targetUser, wasActive, remaining };
        },

        async unban(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || (actor.role !== 'owner' && actor.role !== 'admin')) {
                throw serviceError('not-authorized', 'Seuls le propriétaire et les admins peuvent débannir.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'banned') {
                throw serviceError('not-banned', `${targetUsername} n'est pas banni de ce groupe.`);
            }

            await db.removeGroupMember(group.id, targetUser.id);
            return targetUser;
        },

        async promote(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                throw serviceError('not-owner', 'Seul le propriétaire peut promouvoir un admin.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') {
                throw serviceError('not-member', `${targetUsername} n'est pas membre actif du groupe.`);
            }
            if (targetMember.role === 'owner' || targetMember.role === 'admin') {
                throw serviceError('already-privileged', `${targetUsername} est déjà ${targetMember.role}.`);
            }

            await db.updateGroupMemberRole(group.id, targetUser.id, 'admin');
            return db.getActiveGroupMembers(group.id);
        },

        async demote(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                throw serviceError('not-owner', 'Seul le propriétaire peut rétrograder un admin.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active' || targetMember.role !== 'admin') {
                throw serviceError('not-admin', `${targetUsername} n'est pas admin dans ce groupe.`);
            }

            await db.updateGroupMemberRole(group.id, targetUser.id, 'member');
            return db.getActiveGroupMembers(group.id);
        },

        async transfer(groupName, actorUser, targetUsername) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active' || actor.role !== 'owner') {
                throw serviceError('not-owner', 'Seul le propriétaire peut transférer la propriété.');
            }

            const targetUser = await db.findUserByName(targetUsername);
            if (!targetUser) {
                throw serviceError('user-not-found', `Utilisateur ${targetUsername} introuvable.`);
            }
            if (targetUser.id === actorUser.id) {
                throw serviceError('already-owner', 'Vous êtes déjà le propriétaire.');
            }

            const targetMember = await db.getGroupMember(group.id, targetUser.id);
            if (!targetMember || targetMember.status !== 'active') {
                throw serviceError('not-member', `${targetUsername} doit être membre actif du groupe.`);
            }

            await db.transferGroupOwnership(group.id, actorUser.id, targetUser.id, false);
            return db.getActiveGroupMembers(group.id);
        },

        async leave(groupName, actorUser, newOwnerName = null) {
            const group = await db.findGroupByName(groupName);
            if (!group) throw serviceError('group-not-found', 'Groupe introuvable.');

            const actor = await db.getGroupMember(group.id, actorUser.id);
            if (!actor || actor.status !== 'active') {
                throw serviceError('not-member', 'Vous n\'êtes pas membre.');
            }

            if (actor.role !== 'owner') {
                await db.removeGroupMember(group.id, actorUser.id);
                const remaining = await db.getActiveGroupMembers(group.id);
                return { deleted: false, remaining, successor: null };
            }

            const allActive = await db.getActiveGroupMembers(group.id);
            const remaining = allActive.filter((m) => m.user_id !== actorUser.id);

            if (remaining.length === 0) {
                await db.deleteGroup(group.id);
                return { deleted: true, remaining: [], successor: null };
            }

            let successor = null;
            if (newOwnerName) {
                successor = remaining.find((m) => m.name === newOwnerName);
                if (!successor) {
                    throw serviceError('invalid-successor', `${newOwnerName} n'est pas un membre actif du groupe.`);
                }
            } else {
                successor = remaining[0];
            }

            await db.transferGroupOwnership(group.id, actorUser.id, successor.user_id, true);
            return {
                deleted: false,
                remaining,
                successor: successor.name,
                automatic: !newOwnerName
            };
        }
    };

    return service;
}

module.exports = { createGroupService };