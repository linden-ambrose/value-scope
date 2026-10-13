import { useEffect, useRef } from "preact/hooks";

/** Moves focus to the element (tabindex -1) when it mounts or `active` turns true. */
export function useFocusOnMount<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (active) ref.current?.focus();
  }, [active]);
  return ref;
}
