// Simple global store to pass a token ref between screens (e.g. Tracker -> Trade).
// Avoids issues with URL query params and Native Tabs focus lifecycle.
import { useState, useCallback, useEffect } from 'react';

let pendingRef = null;
const listeners = new Set();

export function setPendingRef(ref) {
  pendingRef = ref;
  listeners.forEach((fn) => fn(ref));
}

export function getPendingRef() {
  return pendingRef;
}

export function clearPendingRef() {
  pendingRef = null;
}

export function usePendingRef() {
  const [ref, setRef] = useState(pendingRef);

  const onChange = useCallback((newRef) => {
    setRef(newRef);
  }, []);

  useEffect(() => {
    listeners.add(onChange);
    return () => listeners.delete(onChange);
  }, [onChange]);

  return ref;
}
