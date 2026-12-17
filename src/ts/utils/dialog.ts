/**
 * DialogV2 accessor. foundry-vtt-types does not know
 * foundry.applications.api.DialogV2, so the cast lives here once. A function
 * and not a constant: the `foundry` globals do not exist at import time.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const DV2 = () => (foundry as any).applications.api.DialogV2;

/**
 * The trimmed value of an input in a DialogV2, from the third argument of a
 * button callback. Foundry v13 and later give the dialog, with its DOM at
 * `.element`. Foundry v12 gives the DOM element itself.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function dialogInputValue(dialog: any, selector: string): string {
  const root = dialog?.element ?? dialog;
  return (root?.querySelector?.(selector)?.value ?? "").trim();
}
