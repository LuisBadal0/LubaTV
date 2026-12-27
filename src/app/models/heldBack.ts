/** A refresh that wasn't saved because too much of the source would go. */
export interface HeldBack {
  reason: string;
  /** What would be left; sent back when the user accepts it. */
  loss: { missing: number[]; left: number };
}
