import { buildHealthPayload } from "@m365-copilot/proxy-lib";

export default defineEventHandler((event) => {
  const query = getQuery(event);
  const detailed = query.detail === "1" || query.verbose === "1";
  return buildHealthPayload(detailed);
});
