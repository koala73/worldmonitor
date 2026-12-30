import { v, type Infer } from "convex/values";
import { welcomeChannels, welcomeViewports } from "../../shared/welcome-experiment-contract";

export const welcomeChannel = v.union(...welcomeChannels.map((channel) => v.literal(channel)));
export const welcomeViewport = v.union(...welcomeViewports.map((vw) => v.literal(vw)));
export const welcomeExperiment = v.object({
  arm: v.union(v.literal("control"), v.literal("value")),
  channel: welcomeChannel,
  vw: welcomeViewport,
  assignedAt: v.number(),
});
export type WelcomeExperiment = Infer<typeof welcomeExperiment>;

export const authExperiment = v.object({
  arm: v.union(v.literal("chooser"), v.literal("signup")),
  vw: welcomeViewport,
  assignedAt: v.number(),
});
export type AuthExperiment = Infer<typeof authExperiment>;
