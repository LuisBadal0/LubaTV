import { ChangeDetectionStrategy, Component, ElementRef, HostListener, Input } from "@angular/core";
import { NgbActiveModal } from "@ng-bootstrap/ng-bootstrap";

/** Asks what to do with a refresh that would remove much of a source. Closes with "refresh" to go on. */
@Component({
    selector: "app-refresh-anyway-modal",
    templateUrl: "./refresh-anyway-modal.component.html",
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class RefreshAnywayModalComponent {
  /** Why the refresh was held back. */
  @Input() reason = "";

  constructor(
    public activeModal: NgbActiveModal,
    private el: ElementRef<HTMLElement>,
  ) {}

  /** Arrow keys move between the two buttons, for keyboards and TV remotes. */
  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    const buttons = Array.from(this.el.nativeElement.querySelectorAll<HTMLElement>(".modal-footer button"));
    if (event.key == "ArrowLeft" || event.key == "ArrowUp") buttons[0].focus();
    else if (event.key == "ArrowRight" || event.key == "ArrowDown") buttons[1].focus();
    else return;
    event.preventDefault();
  }
}
