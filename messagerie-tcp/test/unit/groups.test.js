const assert = require('node:assert/strict');
const sinon = require('sinon');
const { createDatabase } = require('../../src/server/database.js');
const { createGroupService } = require('../../src/server/groups.js');

describe('Gestion des groupes et des rôles côté serveur', function () {
    let db;
    let groups;
    let alice;
    let david;
    let charlie;

    beforeEach(async function () {
        db = createDatabase(':memory:');
        await db.initDatabase();

        alice = await db.createUser('alice', 'hash-alice');
        david = await db.createUser('david', 'hash-david');
        charlie = await db.createUser('charlie', 'hash-charlie');

        groups = createGroupService(db);
        await groups.create('wob', alice);
    });

    afterEach(async function () {
        await db.close();
    });

    describe('Création et liste des groupes', function () {
        it('commence avec Alice seule dans wob', async function () {
            assert.deepEqual(await groups.members('wob', alice), ['alice']);
            assert.deepEqual(await groups.list(), ['wob']);
        });

        it('refuse de créer un groupe portant un nom déjà pris', async function () {
            await assert.rejects(
                () => groups.create('wob', david),
                { code: 'already-exists' }
            );
            assert.deepEqual(await groups.list(), ['wob']);
        });
    });

    describe('Invitations, adhésions et départs', function () {
        it('refuse l’adhésion si David n’a pas été invité et laisse le groupe intact', async function () {
            await assert.rejects(
                () => groups.join('wob', david),
                { code: 'not-invited' }
            );
            assert.deepEqual(await groups.members('wob', alice), ['alice']);
        });

        it('ajoute David une seule fois après invitation d’Alice', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);

            assert.deepEqual([...(await groups.members('wob', alice))].sort(), ['alice', 'david']);

            // Une seconde tentative d'adhésion est refusée sans doublon
            await assert.rejects(
                () => groups.join('wob', david),
                { code: 'already-member' }
            );
            assert.deepEqual([...(await groups.members('wob', alice))].sort(), ['alice', 'david']);
        });

        it('retire David lorsqu’il quitte le groupe', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);

            await groups.leave('wob', david);
            assert.deepEqual(await groups.members('wob', alice), ['alice']);
        });
    });

    describe('Messages de groupe', function () {
        it('enregistre le message une seule fois et sélectionne les bons destinataires', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);

            const result = await groups.broadcast('wob', alice, 'hello world');
            assert.equal(result.count, 1);
            assert.deepEqual(result.recipients.map((r) => r.name), ['david']);

            const history = await groups.messages('wob', david);
            assert.equal(history.length, 1);
            assert.equal(history[0].sender, 'alice');
            assert.equal(history[0].msg, 'hello world');
        });

        it('refuse la lecture ou l’envoi à un non-membre', async function () {
            await assert.rejects(
                () => groups.broadcast('wob', david, 'intrus'),
                { code: 'not-member' }
            );
            await assert.rejects(
                () => groups.messages('wob', david),
                { code: 'not-member' }
            );
        });
    });

    describe('Modération (kick, ban, unban) et état intact en cas de refus', function () {
        it('refuse l’adhésion de David s’il est banni et laisse membres, bans et messages intacts', async function () {
            await groups.ban('wob', alice, 'david');

            await assert.rejects(
                () => groups.join('wob', david),
                { code: 'banned' }
            );

            const state = await groups.states('wob', alice);
            assert.deepEqual(state.members, ['alice']);
            assert.deepEqual(state.banned, ['david']);
            assert.deepEqual(await groups.messages('wob', alice), []);
        });

        it('permet à David de revenir uniquement après unban et nouvelle invitation', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);
            await groups.ban('wob', alice, 'david');

            await groups.unban('wob', alice, 'david');
            // Débanni ne signifie pas membre automatiquement
            assert.deepEqual(await groups.members('wob', alice), ['alice']);

            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);
            assert.deepEqual([...(await groups.members('wob', alice))].sort(), ['alice', 'david']);
        });
    });

    describe('Hiérarchie des rôles et transfert de propriété', function () {
        beforeEach(async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);
            await groups.invite('wob', alice, 'charlie');
            await groups.join('wob', charlie);
        });

        it('empêche un simple membre d’inviter, expulser ou promouvoir', async function () {
            await assert.rejects(() => groups.kick('wob', charlie, 'david'), { code: 'not-authorized' });
            await assert.rejects(() => groups.promote('wob', charlie, 'david'), { code: 'not-owner' });
        });

        it('permet à un admin d’expulser un membre mais pas le propriétaire ni un autre admin', async function () {
            await groups.promote('wob', alice, 'david');

            // Admin ne peut pas toucher au propriétaire ni nommer un admin
            await assert.rejects(() => groups.kick('wob', david, 'alice'), { code: 'forbidden' });
            await assert.rejects(() => groups.promote('wob', david, 'charlie'), { code: 'not-owner' });

            // Admin ne peut pas toucher à un autre admin
            await groups.promote('wob', alice, 'charlie');
            await assert.rejects(() => groups.ban('wob', david, 'charlie'), { code: 'forbidden' });

            // Après rétrogradation par le propriétaire, l'admin peut expulser le membre
            await groups.demote('wob', alice, 'charlie');
            await groups.kick('wob', david, 'charlie');
            assert.deepEqual([...(await groups.members('wob', alice))].sort(), ['alice', 'david']);
        });

        it('transfère la propriété manuellement via transfer;', async function () {
            await groups.transfer('wob', alice, 'david');
            const state = await groups.states('wob', david);
            assert.equal(state.owner, 'david');
            assert.deepEqual([...state.members].sort(), ['alice', 'charlie', 'david']);
        });

        it('transfère la propriété au membre le plus ancien (ou au successeur choisi) quand le propriétaire quitte', async function () {
            // Transfert au successeur choisi (charlie)
            const res1 = await groups.leave('wob', alice, 'charlie');
            assert.equal(res1.successor, 'charlie');
            assert.equal(res1.automatic, false);

            // Charlie quitte sans successeur -> david devient propriétaire automatiquement
            const res2 = await groups.leave('wob', charlie);
            assert.equal(res2.successor, 'david');
            assert.equal(res2.automatic, true);

            // David quitte alors qu'il est seul -> suppression du groupe
            const res3 = await groups.leave('wob', david);
            assert.equal(res3.deleted, true);
            assert.deepEqual(await groups.list(), []);
        });
    });

    describe('Isolation et doubles de test avec Sinon (TP 05)', function () {
        let notify;

        beforeEach(function () {
            notify = sinon.fake();
            groups = createGroupService(db, { notify });
        });

        afterEach(function () {
            sinon.restore();
        });

        it('notifie les membres actifs lors d’une adhésion valide (sinon.fake)', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);

            assert.equal(notify.callCount, 1);
            const [recipients, payload] = notify.firstCall.args;
            assert.deepEqual(recipients.map((m) => m.name).sort(), ['alice', 'david']);
            assert.deepEqual(payload, {
                action: 'server-group-joined',
                sender: 'serveur',
                group: 'wob',
                user: 'david'
            });
        });

        it('refuse l’adhésion sans notifier si isBanned est remplacé pour répondre true (sinon.replace)', async function () {
            await groups.invite('wob', alice, 'david');
            const group = await db.findGroupByName('wob');

            const fakeIsBanned = sinon.fake.resolves(true);
            sinon.replace(groups, 'isBanned', fakeIsBanned);

            await assert.rejects(
                () => groups.join('wob', david),
                { code: 'banned' }
            );

            assert.equal(fakeIsBanned.callCount, 1);
            assert.deepEqual(fakeIsBanned.firstCall.args, [group.id, david.id]);
            assert.equal(notify.callCount, 0);
            assert.deepEqual(await groups.members('wob', alice), ['alice']);
        });

        it('ne laisse aucune adhésion partielle si le contrôle isBanned lève une erreur (sinon.fake.throws)', async function () {
            await groups.invite('wob', alice, 'david');

            const failingCheck = sinon.fake.throws(new Error('DB_UNAVAILABLE'));
            sinon.replace(groups, 'isBanned', failingCheck);

            await assert.rejects(
                () => groups.join('wob', david),
                { message: 'DB_UNAVAILABLE' }
            );

            assert.equal(notify.callCount, 0);
            assert.deepEqual(await groups.members('wob', alice), ['alice']);
        });

        it('observe uniquement les destinataires de broadcast après resetHistory()', async function () {
            await groups.invite('wob', alice, 'david');
            await groups.join('wob', david);
            await groups.invite('wob', alice, 'charlie');
            await groups.join('wob', charlie);

            notify.resetHistory();

            await groups.broadcast('wob', alice, 'Réunion à 14h');

            assert.equal(notify.callCount, 1);
            const [recipients, payload] = notify.firstCall.args;
            assert.deepEqual(recipients.map((r) => r.name).sort(), ['charlie', 'david']);
            assert.deepEqual(payload, {
                action: 'server-gmessage',
                sender: 'alice',
                group: 'wob',
                msg: 'Réunion à 14h'
            });
        });
    });
});