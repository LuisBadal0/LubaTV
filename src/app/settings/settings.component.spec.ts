import { ComponentFixture, TestBed } from "@angular/core/testing";
import { SettingsComponent } from "./settings.component";
import { mockTauri, TEST_IMPORTS, TEST_PROVIDERS, TEST_SCHEMAS } from "../../testing/test-setup";

describe("SettingsComponent section list", () => {
  let fixture: ComponentFixture<SettingsComponent>;
  let scroller: HTMLElement;

  beforeEach(async () => {
    mockTauri({ get_sources: [{ id: 1, name: "Made-up source", source_type: 0 }] });
    await TestBed.configureTestingModule({
      declarations: [SettingsComponent],
      imports: TEST_IMPORTS,
      providers: TEST_PROVIDERS,
      schemas: TEST_SCHEMAS,
    }).compileComponents();

    // The page scrolls inside #page-scroll, as in the app.
    scroller = document.createElement("div");
    scroller.id = "page-scroll";
    scroller.style.height = "400px";
    scroller.style.overflowY = "auto";
    document.body.appendChild(scroller);
    fixture = TestBed.createComponent(SettingsComponent);
    scroller.appendChild(fixture.nativeElement);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    scroller.remove();
  });

  function scrollToSection(id: string) {
    const section = document.getElementById(id)!;
    scroller.scrollTop +=
      section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 96;
  }

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function highlighted() {
    return (fixture.nativeElement as HTMLElement).querySelector(".subnav button.on")?.textContent?.trim();
  }

  it("highlights General at the top of the page", () => {
    expect(fixture.componentInstance.sectionInView()).toBe("general");
    expect(highlighted()).toBe("General");
  });

  it("follows the section scrolled to", async () => {
    scrollToSection("recording");
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrame();
    fixture.detectChanges();
    expect(highlighted()).toBe("Recording");
  });

  it("highlights the last section at the end of the page", () => {
    scroller.scrollTop = scroller.scrollHeight;
    expect(fixture.componentInstance.sectionInView()).toBe("about");
  });

  it("keeps a clicked section highlighted while the page scrolls past others", async () => {
    fixture.componentInstance.scrollTo("data");
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrame();
    fixture.detectChanges();
    expect(highlighted()).toBe("Data");
  });
});
