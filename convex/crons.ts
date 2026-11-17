import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("expire affiliate credentials", { minutes: 5 }, internal.affiliateState.cleanupExpired);
crons.interval("expire desktop requests and invitations", { minutes: 10 }, internal.desktop.cleanup);
crons.interval("expire owner authenticator sessions", { minutes: 10 }, internal.ownerMfa.cleanup);
export default crons;
