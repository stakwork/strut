/** The fields an approval with a bonus takes (`staff/review-group`, `staff/review-all`). */
import { z } from "zod";
import { BONUS_PERCENT_MAX, PAY_SATS_MAX } from "../../../tasks/tasks.js";

export const bonusRule = z.union([
  z.object({ percent: z.number().int().min(1).max(BONUS_PERCENT_MAX) }).strict(),
  z.object({ sats: z.number().positive().max(PAY_SATS_MAX) }).strict(),
]);

export const approvalFields = {
  verdict: z.enum(["ok", "rejected"]),
  why: z.string().optional(),
  bonus: bonusRule.optional(),
  bonusWhy: z.string().optional(),
  preview: z.boolean().optional(),
  key: z.string().min(1).optional(),
};
