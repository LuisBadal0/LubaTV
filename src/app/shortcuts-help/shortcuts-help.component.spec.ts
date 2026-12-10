import { Component, HostListener, ViewChild } from "@angular/core";
import { ComponentFixture, TestBed } from "@angular/core/testing";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { KeyboardShortcutsModule, ShortcutInput } from "ng-keyboard-shortcuts";
import { ShortcutsHelpComponent, parseKeys } from "./shortcuts-help.component";

// The real ng-keyboard-shortcuts module, as the home screen uses it, so an Angular update
// that breaks the library fails here instead of leaving the home screen blank.
@Component({
  template: `
    <input id="field" />
    <ng-keyboard-shortcuts [shortcuts]="shortcuts" />
    <app-shortcuts-help heading="Help" />
  `,
  standalone: false,
})
class HostComponent {
  @ViewChild(ShortcutsHelpComponent) help!: ShortcutsHelpComponent;
  /** The keys the page behind went back with, as the home screen does. */
  pageKeys: string[] = [];

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (this.help.owns(event)) return;
    if (["Escape", "Backspace", "BrowserBack"].includes(event.key)) this.pageKeys.push(event.key);
  }

  shortcuts: ShortcutInput[] = [
    { key: ["ctrl + f", "cmd + f"], label: "Search", description: "Go to search", command: () => {} },
    { key: "left", label: "Navigation", description: "Go left", command: () => {} },
    { key: "ctrl + q", label: "Search", description: "Clear search", command: () => {} },
    { key: "ctrl + z", command: () => {} },
  ];
}

describe("ShortcutsHelpComponent", () => {
  let fixture: ComponentFixture<HostComponent>;
  let page: HTMLElement;
  let dialogOpen: boolean;

  beforeEach(async () => {
    dialogOpen = false;
    await TestBed.configureTestingModule({
      declarations: [HostComponent, ShortcutsHelpComponent],
      imports: [KeyboardShortcutsModule.forRoot()],
      providers: [{ provide: NgbModal, useValue: { hasOpenModals: () => dialogOpen } }],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    page = fixture.nativeElement;
    fixture.detectChanges();
    // ng-keyboard-shortcuts registers shortcuts on timers.
    await fixture.whenStable();
    fixture.detectChanges();
  });

  function press(key: string, target: EventTarget = document, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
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

  it("doesn't open behind a dialog", () => {
    dialogOpen = true;
    expect(press("F1").defaultPrevented).toBe(true);
    expect(page.querySelector(".help-modal")).toBeNull();

    dialogOpen = false;
    press("F1");
    expect(page.querySelector(".help-modal")).not.toBeNull();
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
  });
});
