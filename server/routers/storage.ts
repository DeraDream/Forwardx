import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { STORAGE_CATEGORIES } from "../../shared/storage";
import {
  storageState,
  storageJob,
  startStorageScan,
  startStorageCleanup,
  storageReclaimCheck,
  storageQuickStatus,
} from "../storageMaintenance";

export const storageRouter = router({
  state: adminProcedure.query(() => storageState()),
  quickStatus: adminProcedure.query(() => storageQuickStatus()),
  job: adminProcedure
    .input(z.object({ id: z.string().uuid() }).strict())
    .query(({ input }) => storageJob(input.id)),
  scan: adminProcedure
    .input(
      z
        .object({ retentionDays: z.union([z.literal(7), z.literal(0)]) })
        .strict()
        .optional(),
    )
    .mutation(({ input }) => startStorageScan(input?.retentionDays)),
  cleanup: adminProcedure
    .input(
      z
        .object({
          scanId: z.string().uuid(),
          categories: z.array(z.enum(STORAGE_CATEGORIES)).min(1).max(4),
          confirmed: z.literal(true),
        })
        .strict(),
    )
    .mutation(({ input }) =>
      startStorageCleanup(input.scanId, input.categories),
    ),
  reclaimCheck: adminProcedure.query(() => storageReclaimCheck()),
});
