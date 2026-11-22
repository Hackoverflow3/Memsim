// memsim saved chats: every Memory Agent conversation, stored per user.
// All reads and writes are scoped by user_id, so a chat id alone grants nothing.

import { randomUUID } from 'node:crypto';

const now = () => new Date().toISOString();

export function listChats(db, userId) {
  return db.prepare(`
    SELECT id, title, created_at, updated_at FROM chats
    WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50
  `).all(userId);
}

export function getChat(db, userId, chatId) {
  return db.prepare('SELECT id, title, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?')
    .get(chatId, userId) ?? null;
}

export function getMessages(db, chatId, limit = 200) {
  // newest `limit` messages, returned oldest first
  return db.prepare(`
    SELECT role, text, created_at FROM (
      SELECT id, role, text, created_at FROM chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `).all(chatId, limit);
}

export function createChat(db, userId, firstMessage) {
  const id = randomUUID();
  const title = firstMessage.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
  db.prepare('INSERT INTO chats (id, user_id, title) VALUES (?, ?, ?)').run(id, userId, title);
  return getChat(db, userId, id);
}

/** Stores one completed exchange (user message + agent reply) atomically. */
export function appendExchange(db, chatId, userText, agentText) {
  db.exec('BEGIN');
  try {
    const insert = db.prepare('INSERT INTO chat_messages (chat_id, role, text) VALUES (?, ?, ?)');
    insert.run(chatId, 'user', userText);
    insert.run(chatId, 'agent', agentText);
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), chatId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function deleteChat(db, userId, chatId) {
  return db.prepare('DELETE FROM chats WHERE id = ? AND user_id = ?').run(chatId, userId).changes > 0;
}
