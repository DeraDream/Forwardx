export const APP_VERSION = "2.4.217-rc.1";
export const ANDROID_APP_VERSION = "2.3.97";
export const ANDROID_APK_RELEASE_VERSION = "2.4.216";
export const AGENT_VERSION = "2.2.259";

export const PANEL_AGENT_COMPATIBILITY_LIMIT = 5;
export const PANEL_AGENT_COMPATIBILITY = [
  { panelVersion: APP_VERSION, agentVersion: AGENT_VERSION },
] as const;
