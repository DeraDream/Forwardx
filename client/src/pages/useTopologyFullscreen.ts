import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

type Mode = "none" | "native" | "overlay";
export async function requestTopologyFullscreen(
  element: Pick<HTMLElement, "requestFullscreen">,
): Promise<"native" | "overlay"> {
  try {
    if (typeof element.requestFullscreen !== "function") return "overlay";
    await element.requestFullscreen();
    return "native";
  } catch {
    return "overlay";
  }
}
type Orientation = {
  lock?: (direction: string) => Promise<void>;
  unlock?: () => void;
};
const orientation = () =>
  screen.orientation as unknown as Orientation | undefined;
export function useTopologyFullscreen(root: RefObject<HTMLDivElement | null>) {
  const [mode, setMode] = useState<Mode>("none");
  const modeRef = useRef<Mode>("none");
  const generation = useRef(0);
  const locked = useRef(false);
  const change = useCallback((value: Mode) => {
    modeRef.current = value;
    setMode(value);
  }, []);
  const unlock = useCallback(() => {
    if (locked.current) {
      try {
        orientation()?.unlock?.();
      } catch {
        /* Unsupported WebView. */
      }
    }
    locked.current = false;
  }, []);
  const exit = useCallback(async () => {
    generation.current++;
    unlock();
    change("none");
    if (document.fullscreenElement === root.current) {
      try {
        await document.exitFullscreen();
      } catch {
        /* Page overlay has already closed. */
      }
    }
  }, [root, unlock, change]);
  const enter = useCallback(async () => {
    const element = root.current;
    if (!element || modeRef.current !== "none") return;
    const ticket = ++generation.current;
    const result = await requestTopologyFullscreen(element);
    if (ticket !== generation.current) {
      if (document.fullscreenElement === element) {
        try {
          await document.exitFullscreen();
        } catch {
          /* Navigation won the race. */
        }
      }
      return;
    }
    change(result);
    if (result === "native") {
      if (matchMedia("(pointer: coarse)").matches) {
        try {
          await orientation()?.lock?.("landscape");
          locked.current = typeof orientation()?.lock === "function";
          if (ticket !== generation.current) unlock();
        } catch {
          /* Portrait CSS fallback supplies the landscape canvas. */
        }
      }
    }
  }, [root, change, unlock]);
  useEffect(() => {
    const sync = () => {
      if (
        modeRef.current === "native" &&
        document.fullscreenElement !== root.current
      ) {
        generation.current++;
        unlock();
        change("none");
      }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && modeRef.current !== "none") void exit();
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("keydown", escape);
    return () => {
      generation.current++;
      unlock();
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("keydown", escape);
    };
  }, [root, unlock, change, exit]);
  useEffect(() => {
    if (mode === "none") return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [mode]);
  return {
    active: mode !== "none",
    overlay: mode === "overlay",
    exit,
    toggle: () => (modeRef.current === "none" ? enter() : exit()),
  };
}
