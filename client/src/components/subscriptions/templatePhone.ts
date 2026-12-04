import { useSyncExternalStore } from "react";
import "./templatePhone.css";

// Match the scoped stylesheet: resizing a mouse-driven desktop is not enough.
const query = "(max-width: 639px) and (pointer: coarse)";
const matches = () => window.matchMedia(query).matches;
function subscribe(notify: () => void) {
  const media = window.matchMedia(query);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}
export const useTemplatePhone = () => useSyncExternalStore(subscribe, matches, () => false);
