import { TestBed } from "@angular/core/testing";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { mockIPC } from "@tauri-apps/api/mocks";
import { SourceTileComponent } from "./source-tile.component";
import { MemoryService } from "../../memory.service";
import { mockTauri, TEST_IMPORTS, TEST_PROVIDERS, TEST_SCHEMAS } from "../../../testing/test-setup";

describe("SourceTileComponent refresh", () => {
  const HELD_BACK = { reason: "There are no movies in it.", loss: { missing: [1], left: 8 } };
  let tile: SourceTileComponent;
  let memory: MemoryService;
  let refreshes: unknown[];

  beforeEach(async () => {
    mockTauri();
    await TestBed.configureTestingModule({
      declarations: [SourceTileComponent],
      imports: TEST_IMPORTS,
      providers: TEST_PROVIDERS,
      schemas: TEST_SCHEMAS,
    }).compileComponents();
    tile = TestBed.createComponent(SourceTileComponent).componentInstance;
    tile.source = { id: 1, name: "Made-up source", source_type: 1 };
    memory = TestBed.inject(MemoryService);
    refreshes = [];
    // Held back until the loss is accepted.
    mockIPC((cmd, args) => {
      if (cmd != "refresh_source") return null;
      const { accepted } = args as { accepted?: unknown };
      refreshes.push(accepted);
      return accepted ? null : HELD_BACK;
    });
  });

  function answerWith(choice: string) {
    const componentInstance = { reason: "" };
    vi.spyOn(TestBed.inject(NgbModal), "open").mockReturnValue({
      componentInstance,
      result: Promise.resolve(choice),
    } as any);
    return componentInstance;
  }

  it("asks before saving a refresh that was held back", async () => {
    const dialog = answerWith("refresh");
    await tile.refresh();
    expect(dialog.reason).toBe(HELD_BACK.reason);
    expect(refreshes).toEqual([undefined, HELD_BACK.loss]);
    expect(memory.ModalRef).toBeUndefined();
    expect(memory.Loading).toBe(false);
  });

  // Escape closes the dialog with "close".
  it.each(["keep", "close"])("changes nothing when the dialog closes with %s", async (choice) => {
    answerWith(choice);
    await tile.refresh();
    expect(refreshes).toEqual([undefined]);
    expect(memory.ModalRef).toBeUndefined();
  });
});
