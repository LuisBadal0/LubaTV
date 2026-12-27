import { TestBed } from "@angular/core/testing";
import { MatMenuModule } from "@angular/material/menu";
import { NgbTooltipModule } from "@ng-bootstrap/ng-bootstrap";
import { ChannelTileComponent } from "./channel-tile.component";
import { Channel } from "../models/channel";
import { MediaType } from "../models/mediaType";
import { mockTauri, TEST_IMPORTS, TEST_PROVIDERS, TEST_SCHEMAS } from "../../testing/test-setup";

describe("ChannelTileComponent", () => {
  beforeEach(async () => {
    mockTauri();
    await TestBed.configureTestingModule({
      declarations: [ChannelTileComponent],
      imports: [...TEST_IMPORTS, NgbTooltipModule, MatMenuModule],
      providers: TEST_PROVIDERS,
      schemas: TEST_SCHEMAS,
    }).compileComponents();
  });

  function render(channel: Channel, poster = false) {
    const fixture = TestBed.createComponent(ChannelTileComponent);
    fixture.componentRef.setInput("channel", channel);
    fixture.componentRef.setInput("id", 0);
    fixture.componentRef.setInput("poster", poster);
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).querySelector(".tile")!;
  }

  const live: Channel = { id: 7, name: "Made-up Channel", media_type: MediaType.livestream };

  it("still shows a channel as playing after another view was open", async () => {
    let stop = () => {};
    mockTauri({ play: new Promise<void>((resolve) => (stop = resolve)) });
    const first = TestBed.createComponent(ChannelTileComponent);
    first.componentRef.setInput("channel", live);
    first.componentRef.setInput("id", 0);
    first.detectChanges();
    const played = first.componentInstance.click();
    first.destroy();

    // A refresh gives channels new ids, and this one's to another channel.
    const again = TestBed.createComponent(ChannelTileComponent);
    again.componentRef.setInput("channel", { ...live, id: 8 });
    again.componentRef.setInput("id", 0);
    again.detectChanges();
    const tile = (again.nativeElement as HTMLElement).querySelector(".tile")!;
    expect(tile.classList).toContain("playing");
    expect(render({ ...live, name: "Other Channel" }).classList).not.toContain("playing");

    stop();
    await played;
    again.detectChanges();
    expect(tile.classList).not.toContain("playing");
  });

  it("stops a playing channel before it records it", async () => {
    const calls: string[] = [];
    let stop = () => {};
    mockTauri({
      get play() {
        calls.push("play");
        return calls.length == 1 ? new Promise<void>((resolve) => (stop = resolve)) : null;
      },
      get cancel_play() {
        calls.push("cancel_play");
        stop();
        return null;
      },
    });
    const fixture = TestBed.createComponent(ChannelTileComponent);
    fixture.componentRef.setInput("channel", live);
    fixture.componentRef.setInput("id", 0);
    fixture.detectChanges();
    const played = fixture.componentInstance.click();
    await fixture.componentInstance.record();
    await played;
    expect(calls).toEqual(["play", "cancel_play", "play"]);
  });

  it("offers to copy the address of a channel, not of a series", () => {
    const copy = (media_type: MediaType) => {
      const fixture = TestBed.createComponent(ChannelTileComponent);
      fixture.componentRef.setInput("channel", { ...live, media_type });
      fixture.componentRef.setInput("id", 0);
      fixture.detectChanges();
      fixture.componentInstance.onRightClick(new MouseEvent("contextmenu"));
      fixture.detectChanges();
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
      const button = buttons.filter((b) => b.textContent?.includes("Copy URL")).pop()!;
      fixture.componentInstance.matMenuTrigger.closeMenu();
      return !button.hidden;
    };
    expect(copy(MediaType.livestream)).toBe(true);
    expect(copy(MediaType.serie)).toBe(false);
  });

  it("shows a channel's logo whole", () => {
    const tile = render({ id: 1, name: "Made-up Channel", image: "logo.png", media_type: MediaType.livestream });
    expect(tile.classList).toContain("art");
    expect(tile.querySelector(".plate")?.classList).not.toContain("cover");
  });

  it("fills the tile with a movie's picture", () => {
    const tile = render({ id: 2, name: "Made-up Movie", image: "poster.png", media_type: MediaType.movie });
    expect(tile.querySelector(".plate")?.classList).toContain("cover");
  });

  it("falls back to initials when a movie has no picture", () => {
    const tile = render({ id: 3, name: "Made-up Movie", media_type: MediaType.movie });
    expect(tile.querySelector(".plate")?.classList).not.toContain("cover");
    expect(tile.querySelector(".initials")?.textContent).toBe("MU");
  });

  it("stands upright in a grid of posters", () => {
    const tile = render({ id: 4, name: "Made-up Series", image: "poster.png", media_type: MediaType.serie }, true);
    expect(tile.classList).toContain("poster");
  });

  it("keeps a category as a plain card, never a poster", () => {
    const tile = render({ id: 5, name: "Made-up Category", media_type: MediaType.group }, true);
    expect(tile.classList).not.toContain("art");
    expect(tile.classList).not.toContain("poster");
  });
});
