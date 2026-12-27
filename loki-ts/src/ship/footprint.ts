// The files a piece of work is likely to touch, read before it runs. New file: nothing owns that set; the ranking is engine10/relevant_files.ts.
import { buildRepoMap } from "../engine10/repomap.ts";
import { selectRelevantFiles, MAX_RELEVANT_FILES } from "../engine10/relevant_files.ts";

export interface Footprint { files: string[] }

/** null when nothing can be read or no file is picked: an unknown footprint never counts as "meets nothing". No model call. */
export function footprintOf(task: string, repoDir: string, map: () => ReturnType<typeof buildRepoMap> = () => buildRepoMap(repoDir)): Footprint | null {
  try {
    const files = selectRelevantFiles(task, map(), MAX_RELEVANT_FILES, repoDir);
    return files.length ? { files: files.sort() } : null;
  } catch {
    return null;
  }
}

/** The paths both pieces plan to touch, sorted. */
export const meets = (a: Footprint, b: Footprint): string[] => {
  const other = new Set(b.files);
  return [...new Set(a.files.filter((f) => other.has(f)))].sort();
};
