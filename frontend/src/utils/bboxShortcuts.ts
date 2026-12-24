export const DEFAULT_KEYS = {
  previous: "ArrowLeft", next: "ArrowRight", create: "KeyN", cycle: "Tab",
  delete: "Delete", backspace: "Backspace", undo: "Ctrl+KeyZ",
  zoomIn: "", zoomOut: "",
  class0: "Digit0", class1: "Digit1", class2: "Digit2", class3: "Digit3", class4: "Digit4",
  class5: "Digit5", class6: "Digit6", class7: "Digit7", class8: "Digit8", class9: "Digit9",
};

export type ShortcutAction = keyof typeof DEFAULT_KEYS;
export type ShortcutOverrides = Partial<typeof DEFAULT_KEYS>;
const actions = Object.keys(DEFAULT_KEYS) as ShortcutAction[];
export const CLASS_KEYS = actions.filter(action => action.startsWith("class"));

const keyNames: Record<string, string> = {
  ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓", Delete: "Del",
  Minus: "-", Equal: "=", Comma: ",", Period: ".", Slash: "/", Backslash: "\\",
  BracketLeft: "[", BracketRight: "]", Quote: "'", Semicolon: ";", Backquote: "`",
  NumpadAdd: "Num +", NumpadSubtract: "Num -", NumpadMultiply: "Num *", NumpadDivide: "Num /",
  NumpadDecimal: "Num .", NumpadEqual: "Num =", NumpadEnter: "Num Enter",
};

export function keyLabel(binding: string) {
  return binding.split("+").map(part =>
    keyNames[part] ?? part.replace(/^(Key|Digit)/, "").replace(/^Numpad/, "Num ")
  ).join(" + ");
}

type KeyInput = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

// Physical keys keep the same bindings when switching between English and Korean.
export function keyBinding(event: KeyInput) {
  const code = event.code || event.key;
  if (!Object.hasOwn(keyNames, code) &&
    !/^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|F([1-9]|1[0-9]|2[0-4])|Backspace|Tab|Space|Enter|Home|End|PageUp|PageDown|Insert|IntlBackslash)$/.test(code)) return "";
  const primary = event.ctrlKey || event.metaKey;
  if (code === "Tab" && (event.shiftKey || primary || event.altKey)) return "";
  return (primary ? "Ctrl+" : "") + (event.altKey ? "Alt+" : "") + (event.shiftKey ? "Shift+" : "") + code;
}

export function actionForKey(overrides: ShortcutOverrides, binding: string) {
  if (!binding) return;
  return actions.find(action => (overrides[action] ?? DEFAULT_KEYS[action]) === binding);
}

// A numeric keypad also selects unmodified class slots unless explicitly assigned.
export function shortcutForEvent(overrides: ShortcutOverrides, event: KeyInput) {
  const binding = keyBinding(event);
  const action = actionForKey(overrides, binding);
  if (action || !/^Numpad[0-9]$/.test(binding) || !/^[0-9]$/.test(event.key)) return action;
  const slot = CLASS_KEYS[Number(event.key)];
  return overrides[slot] ? undefined : slot;
}
