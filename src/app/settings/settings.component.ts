import { Component, ElementRef, HostListener, NgZone, ViewChild, ChangeDetectionStrategy } from "@angular/core";
import { debounceTime, distinctUntilChanged, fromEvent, map, Subscription } from "rxjs";
import { Settings } from "../models/settings";
import { invoke } from "@tauri-apps/api/core";
import { ActivatedRoute, Router } from "@angular/router";
import { open } from "@tauri-apps/plugin-dialog";
import { Source } from "../models/source";
import { MemoryService } from "../memory.service";
import { ViewMode } from "../models/viewMode";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { ConfirmDeleteModalComponent } from "../confirm-delete-modal/confirm-delete-modal.component";
import { SORT_TYPES, SortType, getSortTypeText } from "../models/sortType";
import { getVersion } from "@tauri-apps/api/app";
import { UpdateService } from "../update.service";
import { pageScroller } from "../page-scroll";

/** How far below the top of the scrolling area a section counts as the one being read. */
const ACTIVE_LINE = 120;
/** A click on the section list wins over scrolling until the smooth scroll has been still this long. */
const SCROLL_SETTLE_MS = 150;

@Component({
    selector: "app-settings",
    templateUrl: "./settings.component.html",
    styleUrl: "./settings.component.css",
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class SettingsComponent {
  subscriptions: Subscription[] = [];
  settings: Settings = {
    use_stream_caching: true,
    default_view: ViewMode.All,
    volume: 100,
    restream_port: 3000,
    enable_tray_icon: true,
    zoom: 100,
    default_sort: SortType.provider,
    enable_hwdec: true,
    always_ask_save: false,
    enable_gpu: false,
  };
  viewModeEnum = ViewMode;
  sources: Source[] = [];
  expiries: Record<number, number> = {};
  sortTypes = SORT_TYPES;
  @ViewChild("mpvParams") mpvParams!: ElementRef;
  appVersion?: string;
  readonly sections = [
    { id: "general", label: "General" },
    { id: "playback", label: "Playback" },
    { id: "recording", label: "Recording" },
    { id: "restream", label: "Re-stream" },
    { id: "sources", label: "Sources" },
    { id: "data", label: "Data" },
    { id: "about", label: "About" },
  ];
  activeSection = "general";
  private scrollFrame = 0;
  private clickedSection?: string;
  private settleTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private router: Router,
    public memory: MemoryService,
    private nav: Router,
    private modal: NgbModal,
    private route: ActivatedRoute,
    public updates: UpdateService,
    private zone: NgZone,
  ) {
    getVersion()
      .then((version) => (this.appVersion = version))
      .catch(() => {});
  }

  _getSortTypeText(sortType: SortType) {
    return getSortTypeText(sortType);
  }

  isInputFocused(): boolean {
    const activeElement = document.activeElement;
    return (
      activeElement instanceof HTMLInputElement ||
      activeElement instanceof HTMLTextAreaElement ||
      activeElement instanceof HTMLSelectElement
    );
  }

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (
      event.key == "Escape" ||
      event.key == "BrowserBack" ||
      (event.key == "Backspace" && !this.isInputFocused())
    ) {
      if (this.memory.ModalRef) {
        this.memory.ModalRef.close("close");
      } else {
        this.goBack();
      }
      event.preventDefault();
    }
  }

  ngOnInit(): void {
    this.getSettings();
    this.getSources();
    if (this.memory.XtreamSourceIds.size > 0)
      this.getExpiries();
  }

  getSettings() {
    invoke("get_settings").then((x) => {
      this.settings = x as Settings;
      if (this.settings.use_stream_caching == undefined) this.settings.use_stream_caching = true;
      if (this.settings.default_view == undefined) this.settings.default_view = ViewMode.All;
      if (this.settings.volume == undefined) this.settings.volume = 100;
      if (this.settings.restream_port == undefined) this.settings.restream_port = 3000;
      if (this.settings.enable_tray_icon == undefined) this.settings.enable_tray_icon = true;
      if (this.settings.zoom == undefined) this.settings.zoom = 100;
      if (this.settings.default_sort == undefined) this.settings.default_sort = SortType.provider;
      if (this.settings.enable_hwdec == undefined) this.settings.enable_hwdec = true;
      if (this.settings.always_ask_save == undefined) this.settings.always_ask_save = false;
      if (this.settings.enable_gpu == undefined) this.settings.enable_gpu = false;
    });
  }

  getSources() {
    invoke("get_sources").then((x) => {
      this.sources = x as Source[];
      if (this.sources.length == 0) {
        this.memory.AddingAdditionalSource = false;
        this.nav.navigateByUrl("setup");
      }
    });
  }

  getExpiries() {
    invoke("get_all_expiries").then(expiries => {
      this.expiries = expiries as Record<number, number>;
    });
  }

  ngAfterViewInit(): void {
    this.subscriptions.push(
      fromEvent(this.mpvParams.nativeElement, "keyup")
        .pipe(
          map((event: any) => {
            return event.target.value;
          }),
          debounceTime(500),
          distinctUntilChanged(),
        )
        .subscribe(async () => {
          await this.updateSettings();
        }),
    );
    this.subscriptions.push(
      this.memory.RefreshSources.subscribe((_) => {
        this.getSources();
      }),
    );
    this.zone.runOutsideAngular(() =>
      pageScroller().addEventListener("scroll", this.onScroll, { passive: true }),
    );
    // The sidebar links to a section, e.g. settings#sources.
    const fragment = this.route.snapshot.fragment;
    if (fragment) setTimeout(() => this.scrollTo(fragment), 50);
  }

  updateStatus(): string {
    const u = this.updates;
    switch (u.state) {
      case "unsupported":
        return "On this system, updates come through your package manager";
      case "checking":
        return "Checking for updates…";
      case "available":
        return `Version ${u.version} is available`;
      case "downloading":
        return `Downloading version ${u.version}… ${u.progress}%`;
      case "installing":
        return "Installing. LubaTV will restart on its own.";
      case "up-to-date":
        return `You're up to date · checked at ${u.checkedAt?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      case "error":
        return "Couldn't check for updates. Check your connection and try again.";
      default:
        return "LubaTV checks for updates when it starts";
    }
  }

  scrollTo(id: string) {
    this.activeSection = id;
    // Keep the clicked section highlighted while the smooth scroll passes the others.
    this.clickedSection = id;
    this.waitForScrollToSettle();
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  private waitForScrollToSettle() {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => (this.clickedSection = undefined), SCROLL_SETTLE_MS);
  }

  /** Highlights the section being read. Runs outside Angular, at most once per frame. */
  private onScroll = () => {
    if (this.clickedSection) {
      this.waitForScrollToSettle();
      return;
    }
    if (this.scrollFrame) return;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = 0;
      const section = this.sectionInView();
      if (section && section !== this.activeSection)
        this.zone.run(() => (this.activeSection = section));
    });
  };

  /**
   * The last section whose top has scrolled up to the reading line. The page ends before the
   * last sections can scroll up to that line, so over the last stretch of scrolling the line
   * moves down to meet them: each of them is highlighted in turn, and the last one at the end.
   */
  sectionInView(): string | undefined {
    const scroller = pageScroller();
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    if (scroller.scrollTop > 0 && scroller.scrollTop >= maxScroll - 2)
      return this.sections[this.sections.length - 1].id;
    let line = scroller.getBoundingClientRect().top + ACTIVE_LINE;
    const last = document.getElementById(this.sections[this.sections.length - 1].id);
    if (last && maxScroll > 0) {
      const scrollLeft = maxScroll - scroller.scrollTop;
      // How far below the reading line the last section's top stays at the end of the page.
      const shortBy = last.getBoundingClientRect().top - scrollLeft - line;
      if (shortBy > 0) {
        const stretch = Math.min(shortBy, maxScroll);
        line += shortBy * Math.max(0, 1 - scrollLeft / stretch);
      }
    }
    let current: string | undefined;
    for (const { id } of this.sections) {
      const element = document.getElementById(id);
      if (!element) continue;
      if (current && element.getBoundingClientRect().top > line) break;
      current = id;
    }
    return current;
  }

  addSource() {
    this.memory.AddingAdditionalSource = true;
    this.nav.navigateByUrl("setup");
  }

  async refreshAll() {
    this.memory.SeriesRefreshed.clear();
    await this.memory.tryIPC("Successfully updated all sources", "Failed to refresh sources", () =>
      invoke("refresh_all"),
    );
  }

  async goBack() {
    await this.updateSettings();
    this.router.navigateByUrl("");
  }

  async updateSettings() {
    this.settings.mpv_params = this.settings.mpv_params?.trim();
    if (this.settings.mpv_params == "")
      this.settings.mpv_params = undefined;
    await invoke("update_settings", { settings: this.settings });
  }

  async selectFolder() {
    const folder = await open({
      multiple: false,
      directory: true,
      canCreateDirectories: true,
    });
    if (folder) {
      this.settings.recording_path = folder;
      await this.updateSettings();
    }
  }

  async nuke() {
    this.memory.ModalRef = this.modal.open(ConfirmDeleteModalComponent, {
      backdrop: "static",
      size: "xl",
      keyboard: false,
    });
    this.memory.ModalRef.result.then((_) => (this.memory.ModalRef = undefined));
    this.memory.ModalRef.componentInstance.name = "ConfirmDeleteModal";
  }

  async clearHistory() {
    await this.memory.tryIPC(
      "History cleared successfully",
      "Failed to clear history",
      async () => {
        await invoke("clear_history");
      },
    );
  }

  ngOnDestroy(): void {
    // Fields without a change handler (zoom, port, mpv options) save when leaving the page,
    // including through the sidebar.
    this.updateSettings().catch((e) => console.error(e));
    this.subscriptions.forEach((x) => x.unsubscribe());
    pageScroller().removeEventListener("scroll", this.onScroll);
    cancelAnimationFrame(this.scrollFrame);
    clearTimeout(this.settleTimer);
  }
}
