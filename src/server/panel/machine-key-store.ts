import { desc, eq } from 'drizzle-orm'

import type { MachineKeyView } from '../../shared/panel'
import type { Database } from '../db'
import { machineKey } from '../db/schema'

import { hashKey, stateOf, viewOf, type MachineKeyRow, type StoredKey } from './machine-keys'

/** The machine keys the panel stores (#1756): rows of names, scopes, expiries and hashes, never a key's value. */

const COLUMNS = {
  id: machineKey.id,
  name: machineKey.name,
  scope: machineKey.scope,
  hash: machineKey.hash,
  createdAt: machineKey.createdAt,
  expiresAt: machineKey.expiresAt,
  revokedAt: machineKey.revokedAt,
  lastUsedAt: machineKey.lastUsedAt,
}

export async function insertKey(db: Database, row: MachineKeyRow): Promise<MachineKeyView> {
  const [stored] = await db.insert(machineKey).values(row).returning(COLUMNS)
  if (!stored) throw new Error('the machine key was not stored')
  return viewOf(stored)
}

export async function listKeys(db: Database): Promise<MachineKeyView[]> {
  const rows = await db.select(COLUMNS).from(machineKey).orderBy(desc(machineKey.id))
  const now = new Date()
  return rows.map((row) => viewOf(row, now))
}

/** Revokes a key: its row stays, with who revoked it and when. Answers false when there is no such key. */
export async function revokeKey(db: Database, id: number, actor: string): Promise<boolean> {
  const [row] = await db.select(COLUMNS).from(machineKey).where(eq(machineKey.id, id))
  if (!row) return false
  if (!row.revokedAt)
    await db
      .update(machineKey)
      .set({ revokedAt: new Date(), revokedBy: actor })
      .where(eq(machineKey.id, id))
  return true
}

/** The stored key a value hashes to, whatever its state; the caller decides from `stateOf`. */
export async function keyByValue(db: Database, value: string): Promise<StoredKey | undefined> {
  const [row] = await db
    .select(COLUMNS)
    .from(machineKey)
    .where(eq(machineKey.hash, hashKey(value)))
  return row
}

/** The stored key a value names, only while it is active. */
export async function activeKey(db: Database, value: string): Promise<StoredKey | undefined> {
  const row = await keyByValue(db, value)
  return row && stateOf(row) === 'active' ? row : undefined
}

export async function touchKey(db: Database, id: number): Promise<void> {
  await db.update(machineKey).set({ lastUsedAt: new Date() }).where(eq(machineKey.id, id))
}
