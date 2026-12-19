import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { Icon } from "./Icon";

export interface SelectMenuOption {
  value: string;
  label: string;
}

interface SelectMenuProps {
  id?: string;
  value?: string;
  defaultValue?: string;
  options: SelectMenuOption[];
  onChange?: (value: string) => void;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  // 스크롤 상자 안의 메뉴용 — 목록을 화면 기준(fixed)으로 띄워 상자에 잘리지 않게 하고, 밖이 스크롤되면 닫는다
  floating?: boolean;
}

// 떠 있는 목록의 자리: 트리거 바로 아래, 아래 자리가 모자라면 위. 높이는 화면 안 남은 자리까지 (CSS 최대 320px)
export function floatingPlace(trigger: DOMRect, viewportHeight: number): CSSProperties {
  const gap = 4;
  const below = viewportHeight - trigger.bottom - gap * 2;
  const above = trigger.top - gap * 2;
  const up = below < 200 && above > below;
  return {
    position: "fixed",
    left: trigger.left,
    width: trigger.width,
    maxHeight: Math.min(320, up ? above : below),
    overscrollBehavior: "contain",
    ...(up
      ? { top: "auto", bottom: viewportHeight - trigger.top + gap }
      : { top: trigger.bottom + gap }),
  };
}

export function SelectMenu({
  id,
  value,
  defaultValue,
  options,
  onChange,
  ariaLabel,
  className,
  disabled = false,
  floating = false,
}: SelectMenuProps) {
  const generatedId = useId();
  const triggerId = id ?? `select-menu-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;
  const controlled = value !== undefined;
  const [internalValue, setInternalValue] = useState(
    defaultValue ?? options[0]?.value ?? "",
  );
  const [open, setOpen] = useState(false);
  const [floatingStyle, setFloatingStyle] = useState<CSSProperties>();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedValue = controlled ? value : internalValue;
  const selectedIndex = Math.max(
    0,
    options.findIndex((option) => option.value === selectedValue),
  );
  const selectedOption = options[selectedIndex];

  useEffect(() => {
    if (!open) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    // 떠 있는 목록은 트리거를 따라가지 않으므로, 표나 창이 스크롤되거나 크기가 바뀌면 닫는다 (목록 안 스크롤은 제외)
    const closeFloating = (event: Event) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return;
      setOpen(false);
      if (rootRef.current?.contains(document.activeElement)) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    if (floating) {
      window.addEventListener("scroll", closeFloating, true);
      window.addEventListener("resize", closeFloating);
    }
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("scroll", closeFloating, true);
      window.removeEventListener("resize", closeFloating);
    };
  }, [open, floating]);

  const focusOption = (index: number) => {
    requestAnimationFrame(() => optionRefs.current[index]?.focus());
  };

  const openAt = (index: number) => {
    if (disabled || options.length === 0) return;
    if (floating && triggerRef.current) {
      setFloatingStyle(floatingPlace(triggerRef.current.getBoundingClientRect(), window.innerHeight));
    }
    setOpen(true);
    focusOption(Math.min(Math.max(index, 0), options.length - 1));
  };

  const choose = (nextValue: string) => {
    if (!controlled) setInternalValue(nextValue);
    onChange?.(nextValue);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openAt(selectedIndex);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openAt(selectedIndex);
    } else if (event.key === "Home") {
      event.preventDefault();
      openAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      openAt(options.length - 1);
    }
  };

  const handleOptionKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusOption((index + 1) % options.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusOption((index - 1 + options.length) % options.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusOption(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusOption(options.length - 1);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className={`select-menu${className ? ` ${className}` : ""}`} ref={rootRef}>
      <button
        className="select select-menu-trigger"
        id={triggerId}
        type="button"
        ref={triggerRef}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        onClick={() => {
          if (open) setOpen(false);
          else openAt(selectedIndex);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span>{selectedOption?.label ?? "선택"}</span>
        <Icon name={open ? "chevron-up" : "chevron-down"} size={15} />
      </button>
      {open ? (
        <div className="select-menu-popover" ref={popoverRef} style={floatingStyle} id={listboxId} role="listbox" aria-labelledby={ariaLabel ? undefined : triggerId}>
          {options.map((option, index) => (
            <button
              className={`select-menu-option${option.value === selectedValue ? " is-selected" : ""}`}
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === selectedValue}
              ref={(node) => { optionRefs.current[index] = node; }}
              onClick={() => choose(option.value)}
              onKeyDown={(event) => handleOptionKeyDown(event, index)}
            >
              <span>{option.label}</span>
              {option.value === selectedValue ? <Icon name="check" size={14} /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
