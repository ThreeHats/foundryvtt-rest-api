/**
 * DialogV2 accessor. foundry-vtt-types does not know
 * foundry.applications.api.DialogV2, so the cast lives here once. A function
 * and not a constant: the `foundry` globals do not exist at import time.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const DV2 = () => (foundry as any).applications.api.DialogV2;
