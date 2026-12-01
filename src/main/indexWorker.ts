// Full-text search runs here, off the main process's event loop, so a big
// vault search never delays saving or the editor bridge. The main process
// keeps this worker's copy of note texts in step with the index.

import { parentPort, workerData } from "node:worker_threads";
import { clearFoldCache, search, type SearchNote } from "@core/vaultSearch";

export type WorkerRequest =
  | { type: "update"; notes: SearchNote[] }
  | { type: "remove"; paths: string[] }
  | { type: "clear" }
  | { type: "search"; id: number; query: string; matchCase: boolean; useRegex: boolean; maxLines?: number; gen?: number };

const notes = new Map<string, SearchNote>();
let noteList: SearchNote[] | null = null;
const cancelState = workerData instanceof SharedArrayBuffer ? new Int32Array(workerData) : null;

function allNotes(): SearchNote[] {
  if (!noteList) noteList = [...notes.values()];
  return noteList;
}

parentPort?.on("message", (request: WorkerRequest) => {
  switch (request.type) {
    case "update":
      for (const note of request.notes) notes.set(note.path, note);
      noteList = null;
      break;
    case "remove":
      for (const path of request.paths) notes.delete(path);
      noteList = null;
      break;
    case "clear":
      notes.clear();
      noteList = null;
      clearFoldCache();
      break;
    case "search": {
      if (request.gen !== undefined && cancelState && Atomics.load(cancelState, 0) !== request.gen) {
        parentPort?.postMessage({ id: request.id, outcome: { hits: [], totalMatches: 0, truncated: false } });
        break;
      }
      const outcome = search(request.query, allNotes(), {
        matchCase: request.matchCase,
        useRegex: request.useRegex,
        maxLines: request.maxLines,
      });
      parentPort?.postMessage({ id: request.id, outcome });
      break;
    }
  }
});
