import { storageRouter } from './routers/storage';
import { userEndpointRouter } from "./routers/userEndpoint";
import { systemRouter } from "./_core/systemRouter";
import { paymentRouter } from "./payment";
import { router } from "./_core/trpc";
import { agentTokensRouter } from "./routers/agentTokens";
import { agentExecutionEventsRouter } from "./routers/agentExecutionEvents";
import { agentLinksRouter } from "./routers/agentLinks";
import { announcementsRouter } from "./routers/announcements";
import { authRouter } from "./routers/auth";
import { billingRouter } from "./routers/billing";
import { dashboardRouter } from "./routers/dashboard";
import { diagnosticsRouter } from "./routers/diagnostics";
import { networkProfileRouter } from "./routers/networkProfile";
import { forwardGroupsRouter } from "./routers/forwardGroups";
import { hostsRouter } from "./routers/hosts";
import { lookingGlassRouter } from "./routers/lookingGlass";
import { landingRouter } from "./routers/landing";
import { fullChainsRouter } from "./routers/fullChains";
import { plansRouter } from "./routers/plans";
import { pluginsRouter } from "./routers/plugins";
import { rulesRouter } from "./routers/rules";
import { rulePublicationsRouter } from "./routers/rulePublications";
import { setupRouter } from "./routers/setup";
import { telegramRouter } from "./routers/telegram";
import { trafficBillingRouter } from "./routers/trafficBilling";
import { tunnelsRouter } from "./routers/tunnels";
import { topologyAnnotationsRouter } from "./routers/topologyAnnotations";
import { usersRouter } from "./routers/users";

export const appRouter = router({
  system: systemRouter,
  userEndpoint: userEndpointRouter,
  storage: storageRouter,
  setup: setupRouter,
  payment: paymentRouter,
  billing: billingRouter,
  plans: plansRouter,
  plugins: pluginsRouter,
  auth: authRouter,
  dashboard: dashboardRouter,
  diagnostics: diagnosticsRouter,
  networkProfile: networkProfileRouter,
  users: usersRouter,
  hosts: hostsRouter,
  agentLinks: agentLinksRouter,
  agentExecutionEvents: agentExecutionEventsRouter,
  lookingGlass: lookingGlassRouter,
  landing: landingRouter,
  fullChains: fullChainsRouter,
  rules: rulesRouter,
  rulePublications: rulePublicationsRouter,
  forwardGroups: forwardGroupsRouter,
  tunnels: tunnelsRouter,
  topologyAnnotations: topologyAnnotationsRouter,
  telegram: telegramRouter,
  trafficBilling: trafficBillingRouter,
  agentTokens: agentTokensRouter,
  announcements: announcementsRouter,
});

export type AppRouter = typeof appRouter;
