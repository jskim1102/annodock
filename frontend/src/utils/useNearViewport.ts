import { useEffect, useRef, useState } from "react";

// Blob-backed images must defer the authenticated request itself.
const listeners = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | undefined;

export function useNearViewport<T extends HTMLElement>(defer: boolean) {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  const ready = !defer || visible || typeof IntersectionObserver === "undefined";
  useEffect(() => {
    const node = ref.current;
    if (ready || !node) return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) listeners.get(entry.target)?.();
      }
    }, { rootMargin: "300px 0px" });
    listeners.set(node, () => setVisible(true));
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      listeners.delete(node);
    };
  }, [ready]);
  return { ref, ready };
}
