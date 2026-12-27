import { ComponentFixture, TestBed } from "@angular/core/testing";
import { mockIPC } from "@tauri-apps/api/mocks";
import { RestreamModalComponent } from "./restream-modal.component";
import {
  TEST_IMPORTS,
  TEST_PROVIDERS,
  TEST_SCHEMAS,
  mockTauri,
} from "../../testing/test-setup";

describe("RestreamModalComponent", () => {
  let fixture: ComponentFixture<RestreamModalComponent>;
  let calls: string[];
  let finish: () => void;

  beforeEach(async () => {
    calls = [];
    mockTauri();
    mockIPC(
      (cmd) => {
        calls.push(cmd);
        if (cmd === "get_network_info") return { port: 3000, local_ips: ["ip"], wan_ip: "wan" };
        if (cmd === "start_restream") return new Promise<void>((resolve) => (finish = resolve));
        return null;
      },
      { shouldMockEvents: true },
    );
    await TestBed.configureTestingModule({
      declarations: [RestreamModalComponent],
      imports: TEST_IMPORTS,
      providers: TEST_PROVIDERS,
      schemas: TEST_SCHEMAS,
    }).compileComponents();
    fixture = TestBed.createComponent(RestreamModalComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it("stops the re-stream when it closes before the re-stream is running", () => {
    fixture.componentInstance.start();
    fixture.destroy();
    expect(calls).toContain("stop_restream");
  });

  it("has nothing to stop once the re-stream has ended", async () => {
    const started = fixture.componentInstance.start();
    finish();
    await started;
    fixture.destroy();
    expect(calls).not.toContain("stop_restream");
  });
});
