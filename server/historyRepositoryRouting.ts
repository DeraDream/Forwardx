import { STORAGE_HISTORY_TABLES } from "../shared/storage";
import * as business from "./dbRuntime";
import {
  historySplitEnabled,
  executeHistoryRaw,
  queryHistoryRaw,
  insertHistoryRows,
} from "./historyRuntime";

// Internal repositories contain both configuration and historical operations.
// Route only explicit, allowlisted table references; never attach the business
// database to history. External callers cannot supply SQL to these helpers.
const tables = new Set<string>(STORAGE_HISTORY_TABLES);
export function targetsHistory(sql: string) {
  const references = [
    ...sql.matchAll(
      /\b(?:FROM|JOIN|INTO|UPDATE)\s+["`]?([a-z_][a-z_0-9]*)["`]?/gi,
    ),
  ].map((match) => match[1].toLowerCase());
  return references.some((table) => tables.has(table));
}
export async function queryRaw<T = Record<string, any>>(
  sql: string,
  params: any[] = [],
): Promise<T[]> {
  return historySplitEnabled() && targetsHistory(sql)
    ? queryHistoryRaw<T>(sql, params)
    : business.queryRaw<T>(sql, params);
}
export async function executeRaw(sql: string, params: any[] = []) {
  return historySplitEnabled() && targetsHistory(sql)
    ? executeHistoryRaw(sql, params)
    : business.executeRaw(sql, params);
}
export async function insertAndGetId(
  table: string,
  row: Record<string, any>,
): Promise<number> {
  if (!historySplitEnabled() || !tables.has(table))
    return business.insertAndGetId(table, row);
  await insertHistoryRows(table as (typeof STORAGE_HISTORY_TABLES)[number], [
    row,
  ]);
  // These historical callers do not use a generated ID. Avoid returning an ID
  // from another concurrent operation on the independent connection.
  return 0;
}
