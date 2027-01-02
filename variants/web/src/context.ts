import { createContext, useContext, useSyncExternalStore } from "react";
import type { HostState, Runtime } from "./runtime.ts";

export const RuntimeContext = createContext<Runtime | null>(null);

export function useRuntime(): Runtime {
  const rt = useContext(RuntimeContext);
  if (!rt) throw new Error("RuntimeContext is missing");
  return rt;
}

export function useHostState(): HostState {
  const rt = useRuntime();
  return useSyncExternalStore(rt.subscribe, rt.getState);
}
