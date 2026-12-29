/**
 * Type declarations for the canonical schema derivation module.
 *
 * The test suite imports the canonical repair list to verify that every
 * generated artifact (Worker provisioning steps, CLI migration steps and
 * schema.migration.sql) carries the same repairs.
 */

export const LEGACY_COLUMN_MARKER: string;

export const OWNER_TOKEN_ISSUED_AT_BACKFILL_SQL: string;

export const LEGACY_INDEX_CLEANUP: { type: "drop_index"; name: string; sql: string }[];

export const LEGACY_DATA_REPAIRS: { name: string; beforeIndex: string; sql: string }[];

export function readSchemaSql(): string;
