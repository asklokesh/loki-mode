// The copy of the Hub as it answers it. New file: no lib file reads /v1/backup.
import { hubGet } from "./pages";

export interface BackupAnswer { last: { file: string; at: string; size_bytes: number | null; with_keys: boolean } | null; command: string; store: "file" | "database server"; say: string; can: { backup: boolean } }

export const getBackup = (): Promise<BackupAnswer> => hubGet("/v1/backup");
export const sizeWords = (bytes: number | null): string => {
  if (bytes === null) return "size not known";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
