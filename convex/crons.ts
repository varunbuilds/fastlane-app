import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("reap stale ugc jobs", { minutes: 10 }, internal.jobs.reapStaleJobs, {});

crons.interval("prune old webhook events", { hours: 24 }, internal.webhooks.pruneWebhookEvents, {});

export default crons;
