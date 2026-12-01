const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sinon = require('sinon');
const { createDatabase } = require('../../src/server/database.js');
const { createAuthService } = require('../../src/server/auth.js');
const { createGroupService } = require('../../src/server/groups.js');

describe('Comptes, authentification et persistance (TP 06)', function () {
  describe('Tests isolés et asynchrones avec Sinon', function () {
    it('associe le compte accepté à la session lors d’un auth valide', async function () {
      const findUserByName = sinon.fake.resolves({
        id: 7,
        name: 'alice',
        password_hash: 'hachage-fictif'
      });
      const comparePassword = sinon.fake.resolves(true);
      const auth = createAuthService({ findUserByName }, { comparePassword });
      const session = {};

      const response = await auth.authenticate(
        { action: 'auth', name: 'alice', password: 'secret-fictif' },
        session
      );

      assert.deepEqual(response, { action: 'auth-result', ok: true, code: 'AUTH_OK' });
      assert.equal(session.userId, 7);
      assert.equal(session.username, 'alice');
      assert.equal(findUserByName.callCount, 1);
      assert.deepEqual(findUserByName.firstCall.args, ['alice']);
      assert.equal(comparePassword.callCount, 1);
      assert.deepEqual(comparePassword.firstCall.args, ['secret-fictif', 'hachage-fictif']);
    });

    it('renvoie exactement la même réponse publique pour un nom absent et un mauvais mot de passe', async function () {
      const compareFalse = sinon.fake.resolves(false);
      const authExisting = createAuthService(
        { findUserByName: sinon.fake.resolves({ id: 7, name: 'alice', password_hash: 'hash' }) },
        { comparePassword: compareFalse }
      );
      const authMissing = createAuthService(
        { findUserByName: sinon.fake.resolves(null) },
        { comparePassword: sinon.fake.resolves(false) }
      );

      const session1 = {};
      const session2 = {};

      const resWrongPass = await authExisting.authenticate(
        { action: 'auth', name: 'alice', password: 'mauvais-mdp' },
        session1
      );
      const resUnknownUser = await authMissing.authenticate(
        { action: 'auth', name: 'inconnu', password: 'mauvais-mdp' },
        session2
      );

      assert.deepEqual(resWrongPass, { action: 'auth-result', ok: false, code: 'INVALID_CREDENTIALS' });
      assert.deepEqual(resUnknownUser, resWrongPass);
      assert.equal(session1.userId, undefined);
      assert.equal(session2.userId, undefined);
    });

    it('propage le rejet si la recherche en base échoue sans authentifier la session', async function () {
      const findUserByName = sinon.fake.rejects(new Error('SQLITE_BUSY'));
      const comparePassword = sinon.fake.resolves(true);
      const auth = createAuthService({ findUserByName }, { comparePassword });
      const session = {};

      await assert.rejects(
        () => auth.authenticate({ action: 'auth', name: 'alice', password: 'secret' }, session),
        { message: 'SQLITE_BUSY' }
      );

      assert.equal(session.userId, undefined);
      assert.equal(comparePassword.callCount, 0);
    });
  });

  describe('Stockage réel (SQLite + Bcrypt), sécurité de session et redémarrage', function () {
    let tempDbPath;
    let db;
    let auth;
    let groups;

    beforeEach(async function () {
      tempDbPath = path.join(
        os.tmpdir(),
        `messagerie-tcp-auth-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
      );
      db = createDatabase(tempDbPath);
      await db.initDatabase();
      auth = createAuthService(db);
      groups = createGroupService(db);
    });

    afterEach(async function () {
      if (db) {
        await db.close();
        db = null;
      }
      fs.rmSync(tempDbPath, { force: true });
    });

    it('crée un compte avec mot de passe haché et refuse un second register avec le même nom', async function () {
      const res1 = await auth.register({ action: 'register', name: 'alice', password: 'mon-secret-robuste' });
      assert.equal(res1.ok, true);
      assert.equal(res1.code, 'REGISTER_OK');

      const stored = await db.findUserByName('alice');
      assert.ok(stored);
      assert.notEqual(stored.password_hash, 'mon-secret-robuste');
      assert.ok(stored.password_hash.startsWith('$2'));

      // Doublon refusé sans écraser le mot de passe initial
      const res2 = await auth.register({ action: 'register', name: 'alice', password: 'autre-password' });
      assert.deepEqual(res2, { action: 'auth-result', ok: false, code: 'USER_EXISTS' });

      const storedAfter = await db.findUserByName('alice');
      assert.equal(storedAfter.password_hash, stored.password_hash);
    });

    it('authentifie avec le vrai bcrypt et bloque un mauvais mot de passe', async function () {
      await auth.register({ action: 'register', name: 'alice', password: 'secret-valide' });

      const badSession = {};
      const badRes = await auth.authenticate(
        { action: 'auth', name: 'alice', password: 'faux-password' },
        badSession
      );
      assert.equal(badRes.ok, false);
      assert.equal(badSession.userId, undefined);

      const goodSession = {};
      const goodRes = await auth.authenticate(
        { action: 'auth', name: 'alice', password: 'secret-valide' },
        goodSession
      );
      assert.equal(goodRes.ok, true);
      assert.equal(goodSession.username, 'alice');
    });

    it('refuse toute commande avant authentification et laisse messages et groupes intacts', async function () {
      const anonymousSession = {};

      assert.throws(
        () => auth.requireAuthenticatedSession(anonymousSession),
        { code: 'unauthenticated' }
      );

      assert.deepEqual(await groups.list(), []);
    });

    it('ignore sender: david après connexion d’Alice et utilise l’identité de session', async function () {
      const davidReg = await auth.register({ action: 'register', name: 'david', password: 'mdp-david' });
      await groups.create('club-david', davidReg.user);

      const aliceSession = {};
      await auth.register({ action: 'register', name: 'alice', password: 'mdp-alice' }, aliceSession);

      // Alice forge un paquet avec sender: 'david' pour tenter d'inviter ou lire le groupe de David
      const forgedPacket = { action: 'members', sender: 'david', group: 'club-david' };
      const realActor = auth.resolveSessionActor(aliceSession, forgedPacket);

      assert.equal(realActor.name, 'alice');
      await assert.rejects(
        () => groups.members('club-david', realActor),
        { code: 'not-member' }
      );
    });

    it('retrouve les données après reconnexion et redémarrage pour le bon compte uniquement', async function () {
      // 1. Premier démarrage : Alice et Bob créent leurs comptes et données
      const aliceReg = await auth.register({ action: 'register', name: 'alice', password: 'secret-alice' });
      const bobReg = await auth.register({ action: 'register', name: 'bob', password: 'secret-bob' });

      await groups.create('projet-secret', aliceReg.user);
      await groups.broadcast('projet-secret', aliceReg.user, 'Note confidentielle d’Alice');
      await db.saveMessage(aliceReg.user.id, 'private', 'Mémo personnel Alice');

      // 2. Fermeture complète de la base (simulation d'arrêt du serveur)
      await db.close();
      db = null;

      // 3. Redémarrage sur le même fichier SQLite
      db = createDatabase(tempDbPath);
      await db.initDatabase();
      auth = createAuthService(db);
      groups = createGroupService(db);

      const aliceSession = {};
      const authAlice = await auth.authenticate(
        { action: 'auth', name: 'alice', password: 'secret-alice' },
        aliceSession
      );
      assert.equal(authAlice.ok, true);

      const aliceActor = auth.resolveSessionActor(aliceSession);
      const aliceHistory = await db.getUserHistory(aliceActor.id);
      assert.equal(aliceHistory.length, 2);
      assert.equal(aliceHistory[0].body, 'Note confidentielle d’Alice');
      assert.equal(aliceHistory[1].body, 'Mémo personnel Alice');
      assert.deepEqual(await groups.members('projet-secret', aliceActor), ['alice']);

      // 4. Bob se connecte après redémarrage : aucun accès aux données d'Alice
      const bobSession = {};
      await auth.authenticate({ action: 'auth', name: 'bob', password: 'secret-bob' }, bobSession);
      const bobActor = auth.resolveSessionActor(bobSession);

      assert.deepEqual(await db.getUserHistory(bobActor.id), []);
      await assert.rejects(
        () => groups.messages('projet-secret', bobActor),
        { code: 'not-member' }
      );
    });
  });
});