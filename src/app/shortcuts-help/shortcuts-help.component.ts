import { ChangeDetectionStrategy, Component, HostListener, Input, OnDestroy, computed, inject, signal } from "@angular/core";
import { toSignal } from "@angular/core/rxjs-interop";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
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
  private handled?: Event;

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    if (target && TYPING_TARGETS.includes(target.nodeName)) return;
    // Only the bare key, pressed once: holding F1 doesn't flicker the help, Ctrl+F1 isn't F1.
    if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key === "F1") {
      event.preventDefault();
      // A dialog keeps the keyboard: the help would open underneath it.
      if (!this.open() && this.modals.hasOpenModals()) return;
      this.handled = event;
      this.toggle();
    } else if (CLOSE_KEYS.includes(event.key) && this.open()) {
      event.preventDefault();
      this.handled = event;
      this.close();
    }
  }

  /**
   * Whether a key press belongs to the help: it is open, or the key just opened or closed
   * it. The page behind ignores these, whichever listener runs first.
   */
  owns(event: Event): boolean {
    return this.open() || event === this.handled;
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
