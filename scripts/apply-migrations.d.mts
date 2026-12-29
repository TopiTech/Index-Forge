/**
 * Type declarations for the migration runner.
 *
 * The file mirrors `scripts/apply-migrations.mjs`. It used to declare a
 * `table` field on the index steps that the implementation never sets, which
 * `skipLibCheck` kept from being reported: a caller that relied on the
 * declared shape would have read `undefined` at runtime.
 */

export interface TableMigrationStep {
  type: "table";
  name: string;
  sql: string;
}

export interface IndexMigrationStep {
  type: "index";
  name: string;
  sql: string;
}

export interface ColumnMigrationStep {
  type: "column";
  table: string;
  name: string;
  sql: string;
}

export interface DropIndexMigrationStep {
  type: "drop_index";
  name: string;
  sql: string;
}

/** Idempotent legacy-data repair that runs only while `beforeIndex` is missing. */
export interface RepairMigrationStep {
  type: "repair";
  name: string;
  beforeIndex: string;
  sql: string;
}

export type MigrationStep =
  | TableMigrationStep
  | IndexMigrationStep
  | ColumnMigrationStep
  | DropIndexMigrationStep
  | RepairMigrationStep;

export interface WranglerRunner {
  cmd: string;
  baseArgs: string[];
  options: {
    encoding: "utf8";
    stdio: ("pipe" | "inherit" | "ignore")[];
    timeout: number;
    maxBuffer: number;
    shell?: boolean;
  };
}

export const MIGRATION_COMMAND_TIMEOUT_MS: number;

export function getWranglerRunner(): WranglerRunner;

export interface DatabaseProbeResult {
  tables: Set<string>;
  indexes: Set<string>;
  columns: Map<string, Set<string>>;
}

export interface CliArgs {
  targetFlag: "--local" | "--remote";
  configPath: string;
  dbName: string;
}

/** Injectable Wrangler command runner (defaults to the real CLI). */
export type WranglerExec = (
  targetFlag: string,
  configPath: string,
  dbName: string,
  sql: string,
) => string;

export const REQUIRED_MIGRATION_STEPS: readonly MigrationStep[];

export const OWNER_TOKEN_BACKFILL_SQL: string;

export function computePendingMigrations(
  probe: DatabaseProbeResult,
  steps?: readonly MigrationStep[],
): MigrationStep[];

/** Throws on malformed JSON or an unexpected result shape (fail-closed). */
export function parseWranglerJson(stdout: string): Record<string, unknown>[];

export function parseCliArgs(args?: readonly string[]): CliArgs;

export function probeDatabase(
  targetFlag: "--local" | "--remote",
  configPath?: string,
  dbName?: string,
  exec?: WranglerExec,
): DatabaseProbeResult;

export function runMigration(
  targetFlag?: "--local" | "--remote",
  configPath?: string,
  dbName?: string,
  exec?: WranglerExec,
): { appliedCount: number; steps: MigrationStep[] };
