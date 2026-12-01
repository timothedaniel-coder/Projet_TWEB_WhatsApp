const assert = require('node:assert/strict');
const { parseCommand } = require('../../src/client/commands.js');

describe('Commandes du client (parseCommand)', function () {
    describe('Partie 1 : Messagerie de base', function () {
        it('transforme send;david;hello world en message privé envoyé par Alice', function () {
            const obtained = parseCommand('send;david;hello world', 'alice');
            assert.deepEqual(obtained, {
                sender: 'alice',
                dest: 'david',
                msg: 'hello world',
                action: 'client-send'
            });
        });

        it('conserve les paramètres dynamiques (expéditeur, destinataire, message avec point-virgule)', function () {
            const obtained = parseCommand('send;charlie;salut; ça va ?', 'bob');
            assert.deepEqual(obtained, {
                sender: 'bob',
                dest: 'charlie',
                msg: 'salut; ça va ?',
                action: 'client-send'
            });
        });

        it('transforme b;hello world en demande de diffusion', function () {
            assert.deepEqual(parseCommand('b;hello world', 'alice'), {
                sender: 'alice',
                msg: 'hello world',
                action: 'client-broadcast'
            });
        });

        it('transforme ls; en demande de liste des clients', function () {
            assert.deepEqual(parseCommand('ls;', 'alice'), {
                sender: 'alice',
                action: 'client-list-clients'
            });
        });

        it('transforme hello en salutation au serveur', function () {
            assert.deepEqual(parseCommand('hello', 'alice'), {
                sender: 'alice',
                action: 'client-hello'
            });
        });

        it('transforme quit; en demande de déconnexion sans fermer le processus', function () {
            assert.deepEqual(parseCommand('quit;', 'alice'), {
                sender: 'alice',
                action: 'client-quit'
            });
        });
    });

    describe('Partie 2 & Rôles : Commandes de groupe', function () {
        const groupCases = [
            {
                line: 'cg;wob',
                expected: { sender: 'alice', group: 'wob', action: 'cgroupe' }
            },
            {
                line: 'groups;',
                expected: { name: 'alice', action: 'groups' }
            },
            {
                line: 'join;wob',
                expected: { sender: 'alice', group: 'wob', action: 'join' }
            },
            {
                line: 'gbroadcast;wob;hello world',
                expected: { sender: 'alice', group: 'wob', msg: 'hello world', action: 'gbroadcast' }
            },
            {
                line: 'members;wob',
                expected: { sender: 'alice', group: 'wob', action: 'members' }
            },
            {
                line: 'msgs;wob',
                expected: { sender: 'alice', group: 'wob', action: 'msgs' }
            },
            {
                line: 'leave;wob',
                expected: { sender: 'alice', group: 'wob', action: 'leave' }
            },
            {
                line: 'leave;wob;david',
                expected: { sender: 'alice', group: 'wob', newOwner: 'david', action: 'leave' }
            },
            {
                line: 'invite;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'invite' }
            },
            {
                line: 'kick;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'kick' }
            },
            {
                line: 'ban;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'ban' }
            },
            {
                line: 'unban;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'unban' }
            },
            {
                line: 'promote;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'promote' }
            },
            {
                line: 'demote;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'demote' }
            },
            {
                line: 'transfer;wob;david',
                expected: { sender: 'alice', group: 'wob', user: 'david', action: 'transfer' }
            },
            {
                line: 'states;wob',
                expected: { sender: 'alice', group: 'wob', action: 'states' }
            }
        ];

        for (const { line, expected } of groupCases) {
            it(`construit la bonne requête pour ${line}`, function () {
                assert.deepEqual(parseCommand(line, 'alice'), expected);
            });
        }
    });

    describe('Partie 3 : Authentification et historique', function () {
        it('transforme register;secret en demande d’inscription', function () {
            assert.deepEqual(parseCommand('register;secret', 'alice'), {
                sender: 'alice',
                password: 'secret',
                action: 'client-register'
            });
        });

        it('transforme login;secret en demande de connexion', function () {
            assert.deepEqual(parseCommand('login;secret', 'alice'), {
                sender: 'alice',
                password: 'secret',
                action: 'client-login'
            });
        });

        it('transforme history; en demande d’historique', function () {
            assert.deepEqual(parseCommand('history;', 'alice'), {
                sender: 'alice',
                action: 'client-history'
            });
        });
    });

    describe('Validation des saisies incorrectes', function () {
        it('retourne null pour une ligne vide', function () {
            assert.equal(parseCommand('   ', 'alice'), null);
        });

        const invalidLines = [
            'send;;hello world',
            'send;david;',
            'b;   ',
            'cg;',
            'join;',
            'gbroadcast;wob;',
            'invite;wob;',
            'kick;wob;',
            'ban;wob;',
            'unban;wob;',
            'promote;wob;',
            'demote;wob;',
            'transfer;wob;',
            'register;',
            'login;',
            'commande-inconnue;'
        ];

        for (const line of invalidLines) {
            it(`refuse la saisie invalide "${line}"`, function () {
                assert.throws(() => parseCommand(line, 'alice'));
            });
        }
    });
});