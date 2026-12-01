const bcrypt = require('bcrypt');

const SALT_ROUNDS = 10;

function authError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function createAuthService(db, deps = {}) {
  const hashPassword = deps.hashPassword || ((plain) => bcrypt.hash(plain, SALT_ROUNDS));
  const comparePassword = deps.comparePassword || ((plain, hash) => bcrypt.compare(plain, hash));

  async function register(request, session = null) {
    const name = typeof request.name === 'string' ? request.name.trim() : '';
    const password = typeof request.password === 'string' ? request.password : '';

    if (!name || !password) {
      return { action: 'auth-result', ok: false, code: 'INVALID_INPUT' };
    }

    const existing = await db.findUserByName(name);
    if (existing) {
      return { action: 'auth-result', ok: false, code: 'USER_EXISTS' };
    }

    const passwordHash = await hashPassword(password);
    const created = await db.createUser(name, passwordHash);

    if (session) {
      session.userId = created.id;
      session.username = created.name;
    }

    return {
      action: 'auth-result',
      ok: true,
      code: 'REGISTER_OK',
      user: { id: created.id, name: created.name }
    };
  }

  async function authenticate(request, session = {}) {
    const name = typeof request.name === 'string' ? request.name.trim() : '';
    const password = typeof request.password === 'string' ? request.password : '';

    if (!name || !password) {
      return { action: 'auth-result', ok: false, code: 'INVALID_CREDENTIALS' };
    }

    const user = await db.findUserByName(name);
    if (!user) {
      return { action: 'auth-result', ok: false, code: 'INVALID_CREDENTIALS' };
    }

    const valid = await comparePassword(password, user.password_hash);
    if (!valid) {
      return { action: 'auth-result', ok: false, code: 'INVALID_CREDENTIALS' };
    }

    session.userId = user.id;
    session.username = user.name;

    return {
      action: 'auth-result',
      ok: true,
      code: 'AUTH_OK'
    };
  }

  function requireAuthenticatedSession(session) {
    if (!session || !session.userId || !session.username) {
      throw authError('unauthenticated', 'Authentification requise avant toute commande.');
    }
    return { id: session.userId, name: session.username };
  }

  function resolveSessionActor(session) {
    // Ignore tout champ "sender" falsifié dans la requête : seule la session fait foi
    return requireAuthenticatedSession(session);
  }

  return {
    register,
    authenticate,
    requireAuthenticatedSession,
    resolveSessionActor
  };
}

let defaultAuthService = null;
function getDefaultAuthService() {
  if (!defaultAuthService) {
    const defaultDb = require('./database.js');
    defaultAuthService = createAuthService(defaultDb);
  }
  return defaultAuthService;
}

module.exports = {
  createAuthService,
  register: (...args) => getDefaultAuthService().register(...args),
  authenticate: (...args) => getDefaultAuthService().authenticate(...args),
  requireAuthenticatedSession: (...args) => getDefaultAuthService().requireAuthenticatedSession(...args),
  resolveSessionActor: (...args) => getDefaultAuthService().resolveSessionActor(...args)
};