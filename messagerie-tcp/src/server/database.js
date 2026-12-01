const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const defaultDbPath = path.join(__dirname, '../../data/chat.db');

function createDatabase(customDbPath = process.env.DB_PATH || defaultDbPath) {
  if (customDbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(customDbPath), { recursive: true });
  }

  const db = new sqlite3.Database(customDbPath, (err) => {
    if (err) {
      console.error('Erreur lors de l\'ouverture de la base SQLite :', err.message);
    } else if (customDbPath !== ':memory:') {
      console.log('Connexion réussie à la base SQLite (chat.db).');
    }
  });

  function run(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  }

  function get(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => {
        if (err) return reject(err);
        resolve(row || null);
      });
    });
  }

  function all(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }

  async function initDatabase() {
    await run('PRAGMA foreign_keys = ON;');

    await run(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS group_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        joined_at INTEGER,
        UNIQUE(group_id, user_id),
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `);

    await run(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        group_id INTEGER DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE SET NULL
      );
    `);

    const columns = await all(`PRAGMA table_info(messages);`);
    if (!columns.some((col) => col.name === 'group_id')) {
      await run(`ALTER TABLE messages ADD COLUMN group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL;`);
    }
  }

  async function createUser(name, passwordHash) {
    const res = await run(`INSERT INTO users (name, password_hash) VALUES (?, ?)`, [name, passwordHash]);
    return { id: res.lastID, name };
  }

  function findUserByName(name) {
    return get(`SELECT * FROM users WHERE name = ?`, [name]);
  }

  async function saveMessage(userId, kind, body, groupId = null) {
    const res = await run(
      `INSERT INTO messages (user_id, kind, body, group_id) VALUES (?, ?, ?, ?)`,
      [userId, kind, body, groupId]
    );
    return { id: res.lastID };
  }

  function getUserHistory(userId) {
    return all(
      `SELECT m.id, m.kind, m.body, m.created_at, g.name AS group_name
       FROM messages m
       LEFT JOIN groups g ON m.group_id = g.id
       WHERE m.user_id = ?
       ORDER BY m.id ASC`,
      [userId]
    );
  }

  function getGroupMessages(groupId) {
    return all(
      `SELECT u.name AS sender, m.body AS msg, m.created_at
       FROM messages m
       JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ?
       ORDER BY m.id ASC`,
      [groupId]
    );
  }

  async function createGroup(name, creatorId) {
    await run('BEGIN TRANSACTION;');
    try {
      const res = await run(`INSERT INTO groups (name) VALUES (?)`, [name]);
      await run(
        `INSERT INTO group_members (group_id, user_id, role, status, joined_at)
         VALUES (?, ?, 'owner', 'active', ?)`,
        [res.lastID, creatorId, Date.now()]
      );
      await run('COMMIT;');
      return { id: res.lastID, name };
    } catch (err) {
      await run('ROLLBACK;');
      throw err;
    }
  }

  function findGroupByName(name) {
    return get(`SELECT * FROM groups WHERE name = ?`, [name]);
  }

  async function getAllGroups() {
    const rows = await all(`SELECT name FROM groups ORDER BY name ASC`);
    return rows.map((r) => r.name);
  }

  function deleteGroup(groupId) {
    return run(`DELETE FROM groups WHERE id = ?`, [groupId]);
  }

  function getGroupMember(groupId, userId) {
    return get(
      `SELECT * FROM group_members WHERE group_id = ? AND user_id = ?`,
      [groupId, userId]
    );
  }

  function getActiveGroupMembers(groupId) {
    return all(
      `SELECT gm.user_id, u.name, gm.role, gm.joined_at
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ? AND gm.status = 'active'
       ORDER BY gm.joined_at ASC, gm.id ASC`,
      [groupId]
    );
  }

  async function getGroupState(groupId) {
    const rows = await all(
      `SELECT u.name, gm.role, gm.status
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ?
       ORDER BY gm.joined_at ASC, gm.id ASC`,
      [groupId]
    );

    let owner = null;
    const admins = [];
    const members = [];
    const invited = [];
    const banned = [];

    for (const row of rows) {
      if (row.status === 'active') {
        members.push(row.name);
        if (row.role === 'owner') owner = row.name;
        else if (row.role === 'admin') admins.push(row.name);
      } else if (row.status === 'invited') {
        invited.push(row.name);
      } else if (row.status === 'banned') {
        banned.push(row.name);
      }
    }

    return { owner, admins, members, invited, banned };
  }

  function upsertGroupMember(groupId, userId, role, status, joinedAt = null) {
    return run(
      `INSERT INTO group_members (group_id, user_id, role, status, joined_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(group_id, user_id) DO UPDATE SET
         role = excluded.role,
         status = excluded.status,
         joined_at = COALESCE(excluded.joined_at, group_members.joined_at)`,
      [groupId, userId, role, status, joinedAt]
    );
  }

  function updateGroupMemberRole(groupId, userId, role) {
    return run(
      `UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?`,
      [role, groupId, userId]
    );
  }

  function removeGroupMember(groupId, userId) {
    return run(
      `DELETE FROM group_members WHERE group_id = ? AND user_id = ?`,
      [groupId, userId]
    );
  }

  async function transferGroupOwnership(groupId, currentOwnerId, newOwnerId, removeOldOwner = false) {
    await run('BEGIN TRANSACTION;');
    try {
      await run(
        `UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?`,
        [groupId, newOwnerId]
      );
      if (removeOldOwner) {
        await run(
          `DELETE FROM group_members WHERE group_id = ? AND user_id = ?`,
          [groupId, currentOwnerId]
        );
      } else {
        await run(
          `UPDATE group_members SET role = 'member' WHERE group_id = ? AND user_id = ?`,
          [groupId, currentOwnerId]
        );
      }
      await run('COMMIT;');
    } catch (err) {
      await run('ROLLBACK;');
      throw err;
    }
  }

  function close() {
    return new Promise((resolve, reject) => {
      db.close((err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  return {
    db,
    initDatabase,
    createUser,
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
    transferGroupOwnership,
    close
  };
}

let defaultInstance = null;
function getDefaultDb() {
  if (!defaultInstance) {
    defaultInstance = createDatabase();
  }
  return defaultInstance;
}

module.exports = {
  createDatabase,
  get db() { return getDefaultDb().db; },
  initDatabase: (...args) => getDefaultDb().initDatabase(...args),
  createUser: (...args) => getDefaultDb().createUser(...args),
  findUserByName: (...args) => getDefaultDb().findUserByName(...args),
  saveMessage: (...args) => getDefaultDb().saveMessage(...args),
  getUserHistory: (...args) => getDefaultDb().getUserHistory(...args),
  getGroupMessages: (...args) => getDefaultDb().getGroupMessages(...args),
  createGroup: (...args) => getDefaultDb().createGroup(...args),
  findGroupByName: (...args) => getDefaultDb().findGroupByName(...args),
  getAllGroups: (...args) => getDefaultDb().getAllGroups(...args),
  deleteGroup: (...args) => getDefaultDb().deleteGroup(...args),
  getGroupMember: (...args) => getDefaultDb().getGroupMember(...args),
  getActiveGroupMembers: (...args) => getDefaultDb().getActiveGroupMembers(...args),
  getGroupState: (...args) => getDefaultDb().getGroupState(...args),
  upsertGroupMember: (...args) => getDefaultDb().upsertGroupMember(...args),
  updateGroupMemberRole: (...args) => getDefaultDb().updateGroupMemberRole(...args),
  removeGroupMember: (...args) => getDefaultDb().removeGroupMember(...args),
  transferGroupOwnership: (...args) => getDefaultDb().transferGroupOwnership(...args),
  close: (...args) => getDefaultDb().close(...args)
};