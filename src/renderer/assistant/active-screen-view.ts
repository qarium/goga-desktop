import { createContext, useCallback, useContext, useLayoutEffect, useState } from "react";
import type { AssistantScreenContext } from "../../shared/assistant-screen";
import { useViewActive } from "../RetainedViews";

type Registration = {screen:"settings"|"processes"|"topics"; view:NonNullable<AssistantScreenContext["view"]>};
type Register = (entry:Registration) => () => void;
export const ActiveScreenView = createContext<Register | null>(null);

export function useActiveScreenRegistration() {
  const [current, setCurrent] = useState<Registration>();
  const register = useCallback<Register>(entry => {
    setCurrent(entry);
    // A retained subtree may leave in the same commit that another owner enters.
    return () => setCurrent(previous => previous === entry ? undefined : previous);
  }, []);
  return {current,register};
}

/** Report the actual rendered mode. Parked pages never own the assistant's live view. */
export function useAssistantScreenView(screen:Registration["screen"], view:Registration["view"] | undefined) {
  const active = useViewActive(), register = useContext(ActiveScreenView);
  useLayoutEffect(() => {
    if (active && register && view) return register({screen,view});
  }, [active,register,screen,view]);
}
