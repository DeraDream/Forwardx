export type EndpointIncident = {
  lastAt: number;
  since: number;
  failures: number;
  blocked: boolean;
};
export type EndpointTransition = "blocked" | "recovered";
/** Only a new, fresh Agent sample counts. Missing reports are not ICMP failures. */
export function advanceEndpointIncident(
  previous: EndpointIncident | undefined,
  sample: { at: number; ms: number | null },
  now: number,
) {
  if (
    now - sample.at > 15000 ||
    sample.at > now ||
    sample.at <= (previous?.lastAt || 0)
  )
    return { state: previous, transition: null };
  const state: EndpointIncident = previous
    ? { ...previous }
    : { lastAt: 0, since: 0, failures: 0, blocked: false };
  let transition: EndpointTransition | null = null;
  if (sample.ms !== null) {
    if (state.blocked) transition = "recovered";
    state.blocked = false;
    state.failures = 0;
    if (!transition) state.since = 0;
  } else {
    // A long gap breaks an unconfirmed streak. Already announced incidents
    // remain open until an actual successful measurement proves recovery.
    if (!state.blocked && sample.at - state.lastAt > 15000) {
      state.since = 0;
      state.failures = 0;
    }
    if (!state.failures) state.since = sample.at;
    state.failures++;
    if (
      !state.blocked &&
      state.failures >= 3 &&
      sample.at - state.since >= 30000
    ) {
      state.blocked = true;
      transition = "blocked";
    }
  }
  state.lastAt = sample.at;
  return { state, transition };
}
