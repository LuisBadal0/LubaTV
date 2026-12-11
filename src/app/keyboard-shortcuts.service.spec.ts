import { TestBed } from "@angular/core/testing";
import { KeyboardShortcutsService, Shortcut, matches } from "./keyboard-shortcuts.service";

function key(key: string, init: KeyboardEventInit = {}) {
  return new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
}

describe("matches", () => {
  it("needs a combination's modifiers, and lets others be held too", () => {
    expect(matches("ctrl + f", key("f", { ctrlKey: true, code: "KeyF" }))).toBe(true);
    expect(matches("ctrl + f", key("F", { ctrlKey: true, shiftKey: true, code: "KeyF" }))).toBe(true);
    expect(matches("ctrl + f", key("f", { code: "KeyF" }))).toBe(false);
    expect(matches("ctrl + f", key("g", { ctrlKey: true, code: "KeyG" }))).toBe(false);
  });

  it("counts a single key with Shift too, but not with Ctrl, Alt or Cmd", () => {
    expect(matches("left", key("ArrowLeft"))).toBe(true);
    expect(matches("left", key("ArrowLeft", { shiftKey: true }))).toBe(true);
    expect(matches("left", key("ArrowLeft", { ctrlKey: true }))).toBe(false);
    expect(matches("left", key("ArrowLeft", { altKey: true }))).toBe(false);
    expect(matches("down", key("ArrowDown"))).toBe(true);
  });

  it("knows space, and Cmd as Ctrl outside macOS", () => {
    expect(matches("ctrl + space", key(" ", { ctrlKey: true, code: "Space" }))).toBe(true);
    expect(matches("cmd + f", key("f", { ctrlKey: true, code: "KeyF" }))).toBe(true);
  });

  it("reads Latin letters as typed, and other letters by their key", () => {
    // AZERTY: the key labelled A sits where QWERTY has Q.
    expect(matches("ctrl + a", key("a", { ctrlKey: true, code: "KeyQ" }))).toBe(true);
    expect(matches("ctrl + q", key("a", { ctrlKey: true, code: "KeyQ" }))).toBe(false);
    // Cyrillic: the key that types а is the F key.
    expect(matches("ctrl + f", key("а", { ctrlKey: true, code: "KeyF" }))).toBe(true);
  });

  it("ignores key presses that have no key", () => {
    expect(matches("ctrl + f", new Event("keydown") as KeyboardEvent)).toBe(false);
  });
});

describe("KeyboardShortcutsService", () => {
  let service: KeyboardShortcutsService;
  let ran: string[];
  let field: HTMLInputElement;

  beforeEach(() => {
    service = TestBed.inject(KeyboardShortcutsService);
    ran = [];
    field = document.createElement("input");
    document.body.appendChild(field);
  });

  afterEach(() => field.remove());

  function add(shortcut: Partial<Shortcut> & { key: string | string[] }) {
    const name = [shortcut.key].flat().join("|");
    return service.add([{ command: () => ran.push(name), ...shortcut }]);
  }

  function press(name: string, init: KeyboardEventInit = {}, target: EventTarget = document) {
    const event = key(name, init);
    target.dispatchEvent(event);
    return event;
  }

  it("runs the shortcut a key press matches, until it is removed", () => {
    const remove = add({ key: ["ctrl + s", "cmd + s"] });
    press("s", { ctrlKey: true, code: "KeyS" });
    expect(ran).toEqual(["ctrl + s|cmd + s"]);

    remove();
    press("s", { ctrlKey: true, code: "KeyS" });
    expect(ran.length).toBe(1);
    expect(service.shortcuts()).toEqual([]);
  });

  it("prevents the browser's own action only when asked", () => {
    const remove = [add({ key: "ctrl + q", preventDefault: true }), add({ key: "ctrl + d" })];
    expect(press("q", { ctrlKey: true, code: "KeyQ" }).defaultPrevented).toBe(true);
    expect(press("d", { ctrlKey: true, code: "KeyD" }).defaultPrevented).toBe(false);
    remove.forEach((x) => x());
  });

  it("leaves keys typed into a text box to it, unless the shortcut allows it", () => {
    const remove = [add({ key: "ctrl + a" }), add({ key: "ctrl + f", allowInInput: true })];
    press("a", { ctrlKey: true, code: "KeyA" }, field);
    press("f", { ctrlKey: true, code: "KeyF" }, field);
    expect(ran).toEqual(["ctrl + f"]);
    remove.forEach((x) => x());
  });

  it("runs only the longer combination when two match", () => {
    const remove = [add({ key: "ctrl + left" }), add({ key: "ctrl + shift + left" })];
    press("ArrowLeft", { ctrlKey: true, shiftKey: true });
    expect(ran).toEqual(["ctrl + shift + left"]);
    remove.forEach((x) => x());
  });

  it("runs nothing while paused, but still keeps the browser's action away", () => {
    const remove = [add({ key: "left" }), add({ key: "ctrl + a", preventDefault: true })];
    service.paused.set(true);
    press("ArrowLeft");
    expect(press("a", { ctrlKey: true, code: "KeyA" }).defaultPrevented).toBe(true);
    expect(ran).toEqual([]);

    service.paused.set(false);
    press("ArrowLeft");
    expect(ran).toEqual(["left"]);
    remove.forEach((x) => x());
  });
});
