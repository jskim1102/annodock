import { useEffect, type MouseEvent, type RefObject } from "react";

export function useDialog(
  initialFocus: RefObject<HTMLInputElement | HTMLButtonElement>,
  busy: boolean,
  onClose: () => void,
) {
  useEffect(() => {
    const target = initialFocus.current;
    target?.focus();
    if (target && "select" in target) target.select();
  }, [initialFocus]);

  useEffect(() => {
    if (busy) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  return (event: MouseEvent<HTMLDivElement>) => {
    if (!busy && event.target === event.currentTarget) onClose();
  };
}
