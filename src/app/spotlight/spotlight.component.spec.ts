import { TestBed } from "@angular/core/testing";
import { SpotlightComponent } from "./spotlight.component";
import { Channel } from "../models/channel";
import { MemoryService } from "../memory.service";
import { MediaType } from "../models/mediaType";
import { mockTauri, TEST_IMPORTS, TEST_PROVIDERS, TEST_SCHEMAS } from "../../testing/test-setup";

describe("SpotlightComponent", () => {
  // A fixed clock: with the real one, the programme's progress could change from 33% to 34%
  // between Angular's two checks, which fails the test.
  const now = Date.UTC(2026, 0, 15, 12, 0, 0);
  const start = now / 1000 - 600;
  const guide = [
    { epg_id: "1", title: "Made-up match", start_timestamp: start, now_playing: true },
    { epg_id: "2", title: "Made-up studio", start_timestamp: start + 1800, now_playing: false },
  ];

  beforeEach(() => {
    // Only the date: the tests wait on real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  async function render(channel: Channel, hasGuide = false, answers: Record<string, unknown> = {}) {
    mockTauri(answers);
    await TestBed.configureTestingModule({
      declarations: [SpotlightComponent],
      imports: TEST_IMPORTS,
      providers: TEST_PROVIDERS,
      schemas: TEST_SCHEMAS,
    }).compileComponents();
    const fixture = TestBed.createComponent(SpotlightComponent);
    fixture.componentRef.setInput("channel", channel);
    fixture.componentRef.setInput("hasGuide", hasGuide);
    fixture.componentRef.setInput("lastWatched", start);
    fixture.detectChanges();
    await fixture.whenStable();
    // The fake backend answers after a turn of the event loop.
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    return fixture;
  }

  it("shows a live channel without its country prefix, and what is on", async () => {
    const fixture = await render(
      { id: 1, name: "PT: Made-up Sport", media_type: MediaType.livestream, source_id: 1 },
      true,
      { get_epg: guide },
    );
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector("h2")?.textContent).toBe("Made-up Sport");
    expect(page.querySelector(".cc")?.textContent).toBe("PT");
    expect(page.querySelector(".live")).not.toBeNull();
    expect(page.querySelector(".now")?.textContent).toContain("Made-up match");
    expect(page.querySelector(".now")?.textContent).toContain("then Made-up studio");
    expect(page.querySelector(".bar")?.getAttribute("aria-valuenow")).toBe("33");
    expect(page.querySelector(".primary")?.textContent).toContain("Watch");
  });

  it("doesn't ask for the guide again when home reloads the same channel", async () => {
    let asked = 0;
    const channel: Channel = { id: 1, name: "PT: Made-up Sport", media_type: MediaType.livestream, source_id: 1 };
    const fixture = await render(channel, true, {
      get get_epg() {
        asked++;
        return guide;
      },
    });
    expect(asked).toBe(1);
    fixture.componentRef.setInput("channel", { ...channel });
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toBe(1);
    expect((fixture.nativeElement as HTMLElement).querySelector(".now")?.textContent).toContain("Made-up match");

    fixture.componentRef.setInput("channel", { ...channel, id: 9 });
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toBe(2);
  });

  it("offers a movie to play, with no guide", async () => {
    const fixture = await render({ id: 2, name: "Made-up Movie", media_type: MediaType.movie, source_id: 1 });
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector(".spotlight")?.classList).toContain("poster");
    expect(page.querySelector(".live")).toBeNull();
    expect(page.querySelector(".now")).toBeNull();
    expect(page.querySelector(".primary")?.textContent).toContain("Play");
    expect(page.querySelector(".kicker")?.textContent).toContain("Movie · watched 10 minutes ago");
    expect(page.textContent).not.toContain("TV guide");
  });

  it("offers to stop the item while it plays", async () => {
    const channel: Channel = { id: 2, name: "Made-up Movie", media_type: MediaType.movie, source_id: 1 };
    const fixture = await render(channel);
    const memory = TestBed.inject(MemoryService);
    memory.setPlaying({ ...channel }, true);
    expect(fixture.componentInstance.action()).toBe("Stop");
    memory.setPlaying(channel, false);
    expect(fixture.componentInstance.action()).toBe("Play");
  });

  it("asks home to start the item", async () => {
    const fixture = await render({ id: 2, name: "Made-up Movie", media_type: MediaType.movie, source_id: 1 });
    const played = vi.fn().mockName("play");
    fixture.componentInstance.play.subscribe(played);
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(".primary")!.click();
    expect(played).toHaveBeenCalled();
  });

  it("toggles the favorite", async () => {
    const channel: Channel = { id: 2, name: "Made-up Movie", media_type: MediaType.movie, favorite: false };
    const fixture = await render(channel);
    await fixture.componentInstance.toggleFavorite();
    expect(channel.favorite).toBe(true);
  });
});
