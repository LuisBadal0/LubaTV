import { DOCUMENT, DestroyRef, Injectable, inject, signal } from "@angular/core";

/** A keyboard shortcut, as the home screen registers them and the F1 help lists them. */
export interface Shortcut {
  /** One combination or several, such as "ctrl + f" or ["ctrl + f", "cmd + f"]. */
  key: string | string[];
  /** The F1 help lists the shortcuts that have both: the label is the group. */
  label?: string;
  description?: string;
  /** Also run when the key is pressed in a text box. Otherwise the text box gets it. */
  allowInInput?: boolean;
  preventDefault?: boolean;
  command: (event: KeyboardEvent) => unknown;
}

const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac OS");

/** Modifier names and the flag each one needs. "cmd" means Ctrl outside macOS. */
const MODIFIERS: Record<string, "ctrlKey" | "altKey" | "shiftKey" | "metaKey"> = {
  ctrl: "ctrlKey",
  control: "ctrlKey",
  ctl: "ctrlKey",
  cmd: isMac ? "metaKey" : "ctrlKey",
  command: isMac ? "metaKey" : "ctrlKey",
  meta: isMac ? "metaKey" : "ctrlKey",
  alt: "altKey",
  option: "altKey",
  shift: "shiftKey",
};

/** KeyboardEvent.key values (lower case) under the names shortcuts use. */
const KEY_NAMES: Record<string, string> = {
  arrowleft: "left",
  arrowright: "right",
  arrowup: "up",
  arrowdown: "down",
  " ": "space",
  esc: "escape",
};

/** Keys typed into these go to them, unless a shortcut allows it (only text boxes can). */
const TEXT_BOXES = ["INPUT", "TEXTAREA", "SELECT"];

/**
 * Whether a key press is a combination such as "ctrl + f" or "left". A combination's
 * modifiers must be held (others may be too); a single key counts only on its own.
 * Letters also match by their place on the keyboard, so Ctrl+F works in any layout.
 */
export function matches(combo: string, event: KeyboardEvent): boolean {
  const parts = combo
    .toLowerCase()
    .split(" ")
    .filter((part) => part && part !== "+");
  const modifiers = parts.filter((part) => part in MODIFIERS);
  const keys = parts.filter((part) => !(part in MODIFIERS));
  if (keys.length !== 1) return false;
  if (modifiers.length === 0) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
  } else if (!modifiers.every((modifier) => event[MODIFIERS[modifier]])) {
    return false;
  }
  const key = event.key.toLowerCase();
  const letter = /^Key([A-Z])$/.exec(event.code)?.[1].toLowerCase();
  return keys[0] === (KEY_NAMES[key] ?? key) || keys[0] === letter;
}

/** The more parts a shortcut's combinations have, the more it wins over a shorter one. */
function priority(shortcut: Shortcut): number {
  const keys = Array.isArray(shortcut.key) ? shortcut.key : [shortcut.key];
  return Math.max(...keys.map((key) => key.split(" ").filter((part) => part && part !== "+").length));
}

function allowedIn(shortcut: Shortcut, event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  if (!target?.nodeName) return true;
  if (target.isContentEditable) return false;
  if (!TEXT_BOXES.includes(target.nodeName)) return true;
  return !!shortcut.allowInInput && target.nodeName === "INPUT";
}

/**
 * The app's keyboard shortcuts: runs the one a key press matches and lists them all for the
 * F1 help. Replaces ng-keyboard-shortcuts and keeps its rules.
 */
@Injectable({ providedIn: "root" })
export class KeyboardShortcutsService {
  private readonly registered = signal<Shortcut[]>([]);
  /** Every registered shortcut, in the order they were added. */
  readonly shortcuts = this.registered.asReadonly();
  /** While true, as when the F1 help is open, no shortcut runs. */
  readonly paused = signal(false);

  constructor() {
    const document = inject(DOCUMENT);
    const listener = (event: KeyboardEvent) => this.onKeyDown(event);
    document.addEventListener("keydown", listener);
    inject(DestroyRef).onDestroy(() => document.removeEventListener("keydown", listener));
  }

  /** Adds shortcuts. Call the returned function to remove them again. */
  add(shortcuts: Shortcut[]): () => void {
    this.registered.update((list) => [...list, ...shortcuts]);
    return () => this.registered.update((list) => list.filter((shortcut) => !shortcuts.includes(shortcut)));
  }

  private onKeyDown(event: KeyboardEvent) {
    if (this.paused()) return;
    let found: Shortcut | undefined;
    for (const shortcut of this.registered()) {
      const keys = Array.isArray(shortcut.key) ? shortcut.key : [shortcut.key];
      if (!keys.some((key) => matches(key, event))) continue;
      // On a tie the one added last wins, as in ng-keyboard-shortcuts.
      if (!found || priority(shortcut) >= priority(found)) found = shortcut;
    }
    if (!found || !allowedIn(found, event)) return;
    if (found.preventDefault) {
      event.preventDefault();
      event.stopPropagation();
    }
    found.command(event);
  }
}
