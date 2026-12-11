import { ChangeDetectionStrategy, Component, HostListener, Input, OnDestroy, computed, inject, signal } from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { MemoryService } from "../memory.service";
import { KeyboardShortcutsHelpService } from "ng-keyboard-shortcuts";

/** A registered shortcut as the help lists it. */
interface HelpShortcut {
  key: string | string[];
  label: string;
  description: string;
}

export interface ShortcutGroup {
  label: string;
  shortcuts: { description: string; keys: string[][] }[];
}

const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac OS");

/** How keys are written in the help, the same symbols ng-keyboard-shortcuts used. */
const SYMBOLS: Record<string, string> = {
  cmd: isMac ? "⌘" : "Ctrl",
  command: isMac ? "⌘" : "Ctrl",
  "left command": isMac ? "⌘" : "Ctrl",
  "right command": isMac ? "⌘" : "Ctrl",
  option: isMac ? "⌥" : "Alt",
  plus: "+",
  left: "←",
  right: "→",
  up: "↑",
  down: "↓",
  alt: isMac ? "⌥" : "Alt",
  ctrl: "Ctrl",
  control: "Ctrl",
  shift: "⇧",
};

/** "ctrl + f" becomes ["Ctrl", "f"]; a shortcut with several combinations gives one list each. */
export function parseKeys(key: string | string[]): string[][] {
  return (Array.isArray(key) ? key : [key]).map((combo) =>
    combo
      .split(" ")
      .filter((part) => part && part !== "+")
      .map((part) => SYMBOLS[part] ?? part),
  );
}

/** Shortcuts grouped by label, in the order the labels first appear. */
export function groupShortcuts(shortcuts: HelpShortcut[]): ShortcutGroup[] {
  const groups = new Map<string, ShortcutGroup>();
  for (const shortcut of shortcuts) {
    let group = groups.get(shortcut.label);
    if (!group) {
      group = { label: shortcut.label, shortcuts: [] };
      groups.set(shortcut.label, group);
    }
    group.shortcuts.push({ description: shortcut.description, keys: parseKeys(shortcut.key) });
  }
  return [...groups.values()];
}

/** Keys typed into these go to the field, not to the help (as ng-keyboard-shortcuts did). */
const TYPING_TARGETS = ["INPUT", "TEXTAREA", "SELECT"];

/** Keys that close the help: the ones that go back elsewhere, a TV remote's Back included. */
const CLOSE_KEYS = ["Escape", "BrowserBack", "Backspace"];

/** Dialogs and menus are drawn in these, over the page: keys pressed in them are theirs. */
const LAYERS = "ngb-modal-window, .cdk-overlay-container";

function isTyping(event: Event): boolean {
  const target = event.target as HTMLElement | null;
  return !!target && TYPING_TARGETS.includes(target.nodeName);
}

/**
 * The F1 help: every keyboard shortcut registered through ng-keyboard-shortcuts, with its
 * description. Replaces ng-keyboard-shortcuts' own help component, which needs
 * ComponentFactoryResolver and no longer works since Angular 22.
 */
@Component({
  selector: "app-shortcuts-help",
  templateUrl: "./shortcuts-help.component.html",
  styleUrl: "./shortcuts-help.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: false,
})
export class ShortcutsHelpComponent implements OnDestroy {
  // Not "title": a static title attribute would also become the overlay's native tooltip.
  @Input() heading = "Keyboard shortcuts";
  @Input() emptyMessage = "No shortcuts available";

  private readonly registered = toSignal(inject(KeyboardShortcutsHelpService).shortcuts$, { initialValue: [] });
  readonly groups = computed(() => groupShortcuts(this.registered()));
  readonly open = signal(false);
  private readonly modals = inject(NgbModal);
  private readonly memory = inject(MemoryService);
  /** The key press that last opened or closed the help, for listeners that run after it. */
  private handled?: Event;
  /** The key that closed the help, while it is held down: its repeats belong to the help. */
  private closedWith?: string;

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (!event.repeat) this.closedWith = undefined;
    if (event.key === "F1") {
      // Only the bare key, pressed once, outside a field: holding F1 doesn't flicker the
      // help, and Ctrl+F1 isn't F1.
      if (isTyping(event) || event.repeat) return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      // A dialog or a context menu keeps the keyboard: the help would open, or close,
      // underneath it.
      if (this.somethingOnTop(event)) return;
      this.handled = event;
      this.toggle();
    } else if (this.closesWith(event)) {
      event.preventDefault();
      this.handled = event;
      this.closedWith = event.key;
      this.close();
    }
  }

  @HostListener("document:keyup", ["$event"])
  onKeyUp(event: KeyboardEvent) {
    if (event.key === this.closedWith) this.closedWith = undefined;
  }

  /**
   * Whether the page behind should leave a key press alone: the help closes with it (or
   * just did, whichever listener runs first), or it repeats the key that closed the help.
   */
  owns(event: KeyboardEvent): boolean {
    if (event === this.handled || this.closesWith(event)) return true;
    return event.repeat && event.key === this.closedWith;
  }

  /** Escape or Back while the help is on top. Backspace typed into a field deletes text. */
  private closesWith(event: KeyboardEvent): boolean {
    if (!this.open() || event.repeat || !CLOSE_KEYS.includes(event.key)) return false;
    if (event.key === "Backspace" && isTyping(event)) return false;
    // A dialog or a context menu opened over the help gets the key first.
    return !this.somethingOnTop(event);
  }

  /**
   * Whether a dialog or a context menu is over the page. A key pressed in one is its own
   * even when it has already closed itself, as a menu does on Escape before the key
   * reaches the document.
   */
  private somethingOnTop(event: Event): boolean {
    if ((event.target as Element | null)?.closest?.(LAYERS)) return true;
    return this.modals.hasOpenModals() || !!this.memory.currentContextMenu?.menuOpen;
  }

  toggle() {
    if (this.open()) this.close();
    else this.show();
  }

  show() {
    this.open.set(true);
    // The page behind the help doesn't scroll while it is open.
    document.addEventListener("wheel", this.blockScroll, { passive: false });
    document.addEventListener("touchmove", this.blockScroll, { passive: false });
  }

  close() {
    this.open.set(false);
    document.removeEventListener("wheel", this.blockScroll);
    document.removeEventListener("touchmove", this.blockScroll);
  }

  ngOnDestroy() {
    this.close();
  }

  private blockScroll = (event: Event) => {
    if (!(event.target as HTMLElement | null)?.closest?.(".help-modal")) event.preventDefault();
  };
}
