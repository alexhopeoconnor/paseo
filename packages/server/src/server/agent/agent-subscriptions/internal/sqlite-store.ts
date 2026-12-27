import { randomUUID } from "node:crypto";
import type { DaemonDatabase, SchemaModule } from "../../../database/index.js";
import type {
  AgentSubscription,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
} from "../store.js";

import {
  createLegacyFinishRecoveryStore,
  LEGACY_FINISH_RECOVERY_SCHEMA,
} from "./legacy-recovery.js";
export {
  migrateLegacyFinishSubscriptions,
  type LegacyUndeliveredNotice,
} from "./legacy-recovery.js";

const SCHEMA_V1 = `
CREATE TABLE agent_subscriptions (
  id TEXT PRIMARY KEY,
  subscriber_agent_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  target_server_id TEXT,
  bound_to_parent INTEGER NOT NULL CHECK (bound_to_parent IN (0, 1)),
  last_notified_turn_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX agent_subscriptions_edge_idx
  ON agent_subscriptions (subscriber_agent_id, target_agent_id, COALESCE(target_server_id, ''));

CREATE INDEX agent_subscriptions_target_idx
  ON agent_subscriptions (target_agent_id, COALESCE(target_server_id, ''));

CREATE INDEX agent_subscriptions_subscriber_idx
  ON agent_subscriptions (subscriber_agent_id);
`;

/** The durable agent subscriptions schema in the daemon database. */
export const agentSubscriptionsSchema: SchemaModule = {
  name: "agent_subscriptions",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { up: (sql) => sql.exec(LEGACY_FINISH_RECOVERY_SCHEMA) },
  ],
};

interface SubscriptionRow {
  id: string;
  subscriber_agent_id: string;
  target_agent_id: string;
  target_server_id: string | null;
  bound_to_parent: number;
  last_notified_turn_id: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  "id, subscriber_agent_id, target_agent_id, target_server_id, bound_to_parent, " +
  "last_notified_turn_id, created_at, updated_at";

function deserializeRow(row: SubscriptionRow): AgentSubscription {
  return {
    id: row.id,
    subscriberAgentId: row.subscriber_agent_id,
    targetAgentId: row.target_agent_id,
    targetServerId: row.target_server_id,
    boundToParent: row.bound_to_parent === 1,
    lastNotifiedTurnId: row.last_notified_turn_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeServerKey(serverId: string | null): string {
  return serverId ?? "";
}

/**
 * Durable SQLite `AgentSubscriptionStore` backed by the daemon database.
 * Open the database with `agentSubscriptionsSchema`.
 */
export function createSqliteAgentSubscriptionStore(
  database: DaemonDatabase,
): AgentSubscriptionStore {
  return {
    legacyRecovery: createLegacyFinishRecoveryStore(database),
    async list(): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions ORDER BY created_at ASC, id ASC`,
          )
          .map(deserializeRow),
      );
    },

    async listBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions WHERE subscriber_agent_id = ? ORDER BY created_at ASC, id ASC`,
            subscriberAgentId,
          )
          .map(deserializeRow),
      );
    },

    async listByTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.read((sql) =>
        sql
          .all<SubscriptionRow>(
            `SELECT ${COLUMNS} FROM agent_subscriptions ` +
              "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? " +
              "ORDER BY created_at ASC, id ASC",
            targetAgentId,
            normalizeServerKey(targetServerId),
          )
          .map(deserializeRow),
      );
    },

    async get(
      subscriberAgentId: string,
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription | null> {
      return database.read((sql) => {
        const row = sql.get<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          subscriberAgentId,
          targetAgentId,
          normalizeServerKey(targetServerId),
        );
        return row ? deserializeRow(row) : null;
      });
    },

    async upsert(input: AgentSubscriptionUpsertInput): Promise<AgentSubscription> {
      return database.write((sql) => {
        const now = new Date().toISOString();
        const serverKey = normalizeServerKey(input.targetServerId);
        const existing = sql.get<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          input.subscriberAgentId,
          input.targetAgentId,
          serverKey,
        );
        if (existing) {
          const nextLastNotifiedTurnId =
            input.lastNotifiedTurnId !== undefined
              ? input.lastNotifiedTurnId
              : existing.last_notified_turn_id;
          sql.run(
            "UPDATE agent_subscriptions " +
              "SET bound_to_parent = ?, last_notified_turn_id = ?, updated_at = ? " +
              "WHERE id = ?",
            input.boundToParent ? 1 : 0,
            nextLastNotifiedTurnId,
            now,
            existing.id,
          );
          return deserializeRow({
            ...existing,
            bound_to_parent: input.boundToParent ? 1 : 0,
            last_notified_turn_id: nextLastNotifiedTurnId,
            updated_at: now,
          });
        }

        const record: AgentSubscription = {
          id: randomUUID(),
          subscriberAgentId: input.subscriberAgentId,
          targetAgentId: input.targetAgentId,
          targetServerId: input.targetServerId,
          boundToParent: input.boundToParent,
          lastNotifiedTurnId: input.lastNotifiedTurnId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        sql.run(
          `INSERT INTO agent_subscriptions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          record.id,
          record.subscriberAgentId,
          record.targetAgentId,
          record.targetServerId,
          record.boundToParent ? 1 : 0,
          record.lastNotifiedTurnId,
          record.createdAt,
          record.updatedAt,
        );
        return record;
      });
    },

    async updateLastNotifiedTurnId(id: string, turnId: string | null): Promise<void> {
      database.write((sql) => {
        sql.run(
          "UPDATE agent_subscriptions SET last_notified_turn_id = ?, updated_at = ? WHERE id = ?",
          turnId,
          new Date().toISOString(),
          id,
        );
      });
    },

    async remove(id: string): Promise<boolean> {
      return database.write(
        (sql) => sql.run("DELETE FROM agent_subscriptions WHERE id = ?", id).changes > 0,
      );
    },

    async removeEdge(
      subscriberAgentId: string,
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<boolean> {
      return database.write(
        (sql) =>
          sql.run(
            "DELETE FROM agent_subscriptions " +
              "WHERE subscriber_agent_id = ? AND target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
            subscriberAgentId,
            targetAgentId,
            normalizeServerKey(targetServerId),
          ).changes > 0,
      );
    },

    async removeParentBoundForTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const serverKey = normalizeServerKey(targetServerId);
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? AND bound_to_parent = 1",
          targetAgentId,
          serverKey,
        );
        if (rows.length === 0) return [];
        sql.run(
          "DELETE FROM agent_subscriptions " +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ? AND bound_to_parent = 1",
          targetAgentId,
          serverKey,
        );
        return rows.map(deserializeRow);
      });
    },

    async removeBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions WHERE subscriber_agent_id = ?`,
          subscriberAgentId,
        );
        if (rows.length === 0) return [];
        sql.run("DELETE FROM agent_subscriptions WHERE subscriber_agent_id = ?", subscriberAgentId);
        return rows.map(deserializeRow);
      });
    },

    async removeByTarget(
      targetAgentId: string,
      targetServerId: string | null,
    ): Promise<AgentSubscription[]> {
      return database.write((sql) => {
        const serverKey = normalizeServerKey(targetServerId);
        const rows = sql.all<SubscriptionRow>(
          `SELECT ${COLUMNS} FROM agent_subscriptions ` +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          targetAgentId,
          serverKey,
        );
        if (rows.length === 0) return [];
        sql.run(
          "DELETE FROM agent_subscriptions " +
            "WHERE target_agent_id = ? AND COALESCE(target_server_id, '') = ?",
          targetAgentId,
          serverKey,
        );
        return rows.map(deserializeRow);
      });
    },
  };
}
