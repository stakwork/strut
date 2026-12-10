import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { seg, staffCall } from "./_door.js";

const localText = z.union([z.string(), z.record(z.string(), z.string())]);

const tutorialCard = z.object({
  id: z.string().min(1),
  title: localText.optional(),
  caption: localText.optional(),
  image: z.string().min(1).optional(),
  badImage: z.string().min(1).optional(),
  goodLabel: localText.optional(),
  badLabel: localText.optional(),
  testId: z.string().min(1).optional(),
});

/** `staff/save-skill`: Create or update a skill and its tutorial deck. */
export default defineStep({
  type: "staff/save-skill",
  effect: "write",
  description:
    "Create or update a skill (PUT /tasks/skills/:slug): metadata, owner, tutorial.cards, enabled, and optional requireReview (bumps required_version when true; bumps tutorial_version whenever tutorial content changes). Answers { skill }. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    slug: z.string().min(1),
    title: localText.optional(),
    description: localText.nullable().optional(),
    owner: z.string().min(1).nullable().optional(),
    tutorial: z.object({ cards: z.array(tutorialCard) }).nullable().optional(),
    enabled: z.boolean().optional(),
    requireReview: z.boolean().optional(),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { slug, ...rest } = cfg;
    return staffCall(ctx, "staff/save-skill", "PUT", `/tasks/skills/${seg(slug)}`, rest);
  },
});
