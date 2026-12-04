import { randomUUID } from "node:crypto";
import { latestConfigRevision } from "./configAudit";
import { withKeyedTaskLock } from "./keyedTaskLock";

// A server session identifies a revision timeline. Database restores can lower
// audit IDs without changing the panel URL. Never label a restored snapshot as
// stale forever, or let an old in-flight response undo an accepted new session.
export function createAgentConfigStateReader(readRevision: () => Promise<number>) {
  let epoch = randomUUID();
  let highestRevision = 0;
  const lock = `agent-config-state-read:${epoch}`;
  return () => withKeyedTaskLock(lock, async () => {
    // Serialize the actual database reads, not just the resulting numbers:
    // out-of-order query completion must not be mistaken for a rollback.
    const revision = await readRevision();
    if (revision < highestRevision) epoch = randomUUID();
    highestRevision = revision;
    return { revision, epoch };
  });
}

export const readAgentConfigState = createAgentConfigStateReader(latestConfigRevision);
