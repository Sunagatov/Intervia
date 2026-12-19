import { useEffect, useState } from "react";
import type { Translate } from "./model";

export function useCooldown(initial = 0) {
  const [seconds, setSeconds] = useState(initial);
  useEffect(() => {
    if (seconds <= 0) return;
    const until = Date.now() + seconds * 1000;
    const timer = setTimeout(
      () => setSeconds(Math.max(0, Math.ceil((until - Date.now()) / 1000))),
      1000,
    );
    return () => clearTimeout(timer);
  }, [seconds]);
  return [seconds, setSeconds] as const;
}

export function waitMessage(t: Translate, seconds: number) {
  return t("Try again in {seconds} s.").replace("{seconds}", String(seconds));
}
