import { randomBytes } from "node:crypto";

import { landingSSKeyBytes, landingSSKeyError, type LandingSSMethod } from "../shared/landingSSMethods";

export function generateLandingSSPassword(method: LandingSSMethod = "aes-256-gcm") {
  const bytes = landingSSKeyBytes(method);
  return bytes ? randomBytes(bytes).toString("base64") : randomBytes(21).toString("base64url");
}

export function assertLandingSSCredentials(protocol: "ss" | "ss2022", method: LandingSSMethod, password: string, managed: boolean) {
  if ((protocol === "ss2022") !== (landingSSKeyBytes(method) > 0)) {
    throw new Error("SS2022 必须使用 2022 加密方式，普通 SS 不能使用 2022 加密方式");
  }
  // External services can use credentials containing multiple SS2022 identity keys.
  // Managed ssserver instances use one standard Base64 key per service.
  const error = managed ? landingSSKeyError(method, password) : null;
  if (error) throw new Error(error);
}
