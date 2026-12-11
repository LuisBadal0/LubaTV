import { Component, HostListener, ViewChild, inject } from "@angular/core";
import { ComponentFixture, TestBed } from "@angular/core/testing";
import { MatMenuModule, MatMenuTrigger } from "@angular/material/menu";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { KeyboardShortcutsService } from "../keyboard-shortcuts.service";
import { MemoryService } from "../memory.service";
import { ShortcutsHelpComponent, parseKeys } from "./shortcuts-help.component";

// Shortcuts registered with the real KeyboardShortcutsService, as the home screen does.
@Component({
  template: `
    <input id="field" />
    <app-shortcuts-help heading="Help" />
    <button type="button" [matMenuTriggerFor]="menu">Menu</button>
    <mat-menu #menu="matMenu"><button mat-menu-item id="menu-item">Play</button></mat-menu>
  `,
  standalone: false,
})
class HostComponent {
  @ViewChild(ShortcutsHelpComponent) help!: ShortcutsHelpComponent;
  @ViewChild(MatMenuTrigger) menu!: MatMenuTrigger;
  /** The keys the page behind went back with, as the home screen does. */
  pageKeys: string[] = [];

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (!["Escape", "Backspace", "BrowserBack"].includes(event.key)) return;
    if (!this.help.owns(event)) this.pageKeys.push(event.key);
  }

  /** The shortcuts that ran. */
  ran: string[] = [];
  readonly removeShortcuts = inject(KeyboardShortcutsService).add([
    { key: ["ctrl + f", "cmd + f"], label: "Search", description: "Go to search", command: () => {} },
    { key: "left", label: "Navigation", description: "Go left", command: () => this.ran.push("left") },
    { key: "ctrl + q", label: "Search", description: "Clear search", command: () => {} },
    { key: "ctrl + z", command: () => {} },
  ]);
}

describe("ShortcutsHelpComponent", () => {
  let fixture: ComponentFixture<HostComponent>;
  let page: HTMLElement;
  let dialogOpen: boolean;
  let memory: { currentContextMenu?: { menuOpen: boolean } | MatMenuTrigger };

  beforeEach(async () => {
    dialogOpen = false;
    memory = {};
    await TestBed.configureTestingModule({
      declarations: [HostComponent, ShortcutsHelpComponent],
      imports: [MatMenuModule],
      providers: [
        { provide: NgbModal, useValue: { hasOpenModals: () => dialogOpen } },
        { provide: MemoryService, useValue: memory },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    page = fixture.nativeElement;
    fixture.detectChanges();
  });

  afterEach(() => fixture.componentInstance.removeShortcuts());

  function press(
    key: string,
    target: EventTarget = document,
    init: KeyboardEventInit = {},
    type = "keydown",
  ) {
    const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    fixture.detectChanges();
    return event;
  }

  const texts = (css: string) => Array.from(page.querySelectorAll(css), (x) => x.textContent?.trim());

  it("opens with F1 and lists the registered shortcuts by label", () => {
    expect(page.querySelector(".help-modal")).toBeNull();

    const event = press("F1");

    expect(event.defaultPrevented).toBe(true);
    expect(page.querySelector("h3")?.textContent).toBe("Help");
    expect(texts(".item-group-label")).toEqual(["Search", "Navigation"]);
    expect(texts(".description")).toEqual(["Go to search", "Clear search", "Go left"]);
    expect(texts(".help-modal__list:last-child .key")).toEqual(["←"]);
  });

  it("closes with F1, Escape or a click outside", () => {
    press("F1");
    press("F1");
    expect(page.querySelector(".help-modal")).toBeNull();

    press("F1");
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(page.querySelector(".help-modal")).toBeNull();

    press("F1");
    page.querySelector(".help-modal__backdrop")!.dispatchEvent(new MouseEvent("mousedown"));
    fixture.detectChanges();
    expect(page.querySelector(".help-modal")).toBeNull();
  });

  it("closes with Backspace or a remote's Back button too", () => {
    for (const key of ["Backspace", "BrowserBack"]) {
      press("F1");
      expect(press(key).defaultPrevented).toBe(true);
      expect(page.querySelector(".help-modal")).toBeNull();
    }
  });

  it("keeps the keys that close it from the page behind", () => {
    for (const key of ["Escape", "Backspace", "BrowserBack"]) {
      press("F1");
      press(key);
    }
    expect(fixture.componentInstance.pageKeys).toEqual([]);

    press("Escape");
    expect(fixture.componentInstance.pageKeys).toEqual(["Escape"]);
  });

  it("owns the key that closed it, for listeners that run after it", () => {
    press("F1");
    const closing = press("Escape");

    expect(fixture.componentInstance.help.owns(closing)).toBe(true);
    expect(fixture.componentInstance.help.owns(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(false);
  });

  it("doesn't open behind a dialog or a context menu", () => {
    dialogOpen = true;
    expect(press("F1").defaultPrevented).toBe(true);
    expect(page.querySelector(".help-modal")).toBeNull();

    dialogOpen = false;
    memory.currentContextMenu = { menuOpen: true };
    press("F1");
    expect(page.querySelector(".help-modal")).toBeNull();

    memory.currentContextMenu.menuOpen = false;
    press("F1");
    expect(page.querySelector(".help-modal")).not.toBeNull();
  });

  it("lets a dialog or a context menu opened over it take Escape", () => {
    press("F1");
    dialogOpen = true;
    expect(press("Escape").defaultPrevented).toBe(false);
    dialogOpen = false;
    memory.currentContextMenu = { menuOpen: true };
    press("BrowserBack");

    expect(page.querySelector(".help-modal")).not.toBeNull();
    expect(fixture.componentInstance.pageKeys).toEqual(["Escape", "BrowserBack"]);
  });

  it("stays open when Escape closes a real context menu over it", () => {
    const host = fixture.componentInstance;
    memory.currentContextMenu = host.menu;
    press("F1");
    host.menu.openMenu();
    fixture.detectChanges();
    const item = document.querySelector<HTMLElement>("#menu-item")!;

    // The menu closes itself on Escape (it reads keyCode) before the key reaches the
    // document.
    press("Escape", item, { keyCode: 27 });

    expect(host.menu.menuOpen).toBe(false);
    expect(page.querySelector(".help-modal")).not.toBeNull();
  });

  it("closes with Escape from a field, and leaves Backspace to the field", () => {
    const field = page.querySelector("#field")!;
    press("F1");
    expect(press("Backspace", field).defaultPrevented).toBe(false);
    expect(page.querySelector(".help-modal")).not.toBeNull();

    expect(press("Escape", field).defaultPrevented).toBe(true);
    expect(page.querySelector(".help-modal")).toBeNull();
  });

  it("closes with Shift+Escape too", () => {
    press("F1");
    press("Escape", document, { shiftKey: true });

    expect(page.querySelector(".help-modal")).toBeNull();
    expect(fixture.componentInstance.pageKeys).toEqual([]);
  });

  it("keeps a held closing key from the page behind until it is let go", () => {
    press("F1");
    press("BrowserBack");
    press("BrowserBack", document, { repeat: true });
    press("BrowserBack", document, { repeat: true });
    expect(fixture.componentInstance.pageKeys).toEqual([]);

    press("BrowserBack", document, {}, "keyup");
    press("BrowserBack");
    expect(fixture.componentInstance.pageKeys).toEqual(["BrowserBack"]);
  });

  it("pauses the shortcuts and keeps the focus while it is open", () => {
    const tile = document.createElement("button");
    page.appendChild(tile);
    tile.focus();

    press("F1");
    expect(document.activeElement).toBe(page.querySelector(".help-modal__container"));
    press("ArrowLeft");
    expect(press("Tab").defaultPrevented).toBe(true);
    expect(fixture.componentInstance.ran).toEqual([]);

    press("Escape");
    expect(document.activeElement).toBe(tile);
    press("ArrowLeft");
    expect(fixture.componentInstance.ran).toEqual(["left"]);
  });

  it("leaves keys typed into a field alone", () => {
    const event = press("F1", page.querySelector("#field")!);

    expect(event.defaultPrevented).toBe(false);
    expect(page.querySelector(".help-modal")).toBeNull();
  });

  it("ignores F1 held down or pressed with a modifier", () => {
    press("F1", document, { repeat: true });
    press("F1", document, { ctrlKey: true });
    press("F1", document, { shiftKey: true });

    expect(page.querySelector(".help-modal")).toBeNull();
  });

  it("doesn't put a tooltip over the page", () => {
    expect(page.querySelector("app-shortcuts-help")?.hasAttribute("title")).toBe(false);
  });

  it("leaves Escape alone while it is closed", () => {
    expect(press("Escape").defaultPrevented).toBe(false);
  });

  it("writes keys with symbols, one list per combination", () => {
    expect(parseKeys("ctrl + f")).toEqual([["Ctrl", "f"]]);
    expect(parseKeys(["left", "shift + up"])).toEqual([["←"], ["⇧", "↑"]]);
    // Outside macOS Cmd is Ctrl, so the two read the same and show once.
    expect(parseKeys(["ctrl + f", "ctrl + space", "cmd + f"])).toEqual([["Ctrl", "f"], ["Ctrl", "space"]]);
  });
});
