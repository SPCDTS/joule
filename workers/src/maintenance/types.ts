import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { ExtractComplete } from "../memory/extractor";
import type { MemoryStore } from "../memory/store";

/** 天数；0 表示不清理。 */
export type MaintenanceConfig = { rawDays: number; rawHardMaxDays: number; summaryDays: number; eventsDays: number };
export type MaintenanceContext = {
  db: SqliteDatabase;
  kv: Pick<DurableObjectStorage, "get" | "put">;
  store: MemoryStore;
  complete: ExtractComplete;
  config: MaintenanceConfig;
  now: number;
};
