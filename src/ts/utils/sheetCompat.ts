/**
 * Sheet element helpers. In v12 sheet.element is jQuery, thus the DOM node is at
 * [0]. In v13 and later it is a native HTMLElement (ApplicationV2).
 */

export function getSheetElement(sheet: any): HTMLElement | null {
    if (!sheet?.element) return null;

    if (sheet.element instanceof HTMLElement) {
        return sheet.element;
    }

    if (sheet.element[0] instanceof HTMLElement) {
        return sheet.element[0];
    }

    return null;
}

/** setTimeout, not rAF: browsers suspend rAF in a background tab and Foundry often runs in one. */
function waitForLayout(): Promise<void> {
    return new Promise<void>(resolve => setTimeout(resolve, 50));
}

function waitForImages(el: HTMLElement, timeoutMs = 2000): Promise<void> {
    const imgs = el.querySelectorAll('img');
    if (imgs.length === 0) return Promise.resolve();

    const promises = Array.from(imgs).map(img => {
        if (img.complete) return Promise.resolve();
        return new Promise<void>(resolve => {
            img.addEventListener('load', () => resolve(), { once: true });
            img.addEventListener('error', () => resolve(), { once: true });
        });
    });

    return Promise.race([
        Promise.all(promises).then(() => {}),
        new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
    ]);
}

/**
 * v12 render(true) is synchronous. v13 and later (ApplicationV2) return a Promise,
 * thus await it, then poll for the element.
 */
export async function renderAndWaitForElement(sheet: any, maxWaitMs = 3000): Promise<HTMLElement> {
    const result = sheet.render(true);
    if (result instanceof Promise) {
        await result;
    }

    const start = Date.now();
    const interval = 100;
    let el: HTMLElement | null = null;
    while (Date.now() - start < maxWaitMs) {
        el = getSheetElement(sheet);
        if (el) break;
        await new Promise(resolve => setTimeout(resolve, interval));
    }

    if (!el) {
        throw new Error(`Sheet element did not appear within ${maxWaitMs} ms of the render`);
    }

    await waitForLayout();
    await waitForImages(el);
    // Settle again after the images load.
    await waitForLayout();

    return el;
}

/**
 * Strips the inline size and position styles that v13 ApplicationV2 and the Foundry
 * window manager set. Those styles make html-to-image clip and offset the capture.
 * Returns a restore function.
 */
export function expandForCapture(el: HTMLElement): () => void {
    const saved = {
        overflow: el.style.overflow,
        width: el.style.width,
        height: el.style.height,
        maxWidth: el.style.maxWidth,
        maxHeight: el.style.maxHeight,
        position: el.style.position,
        left: el.style.left,
        top: el.style.top,
        transform: el.style.transform,
    };

    el.style.overflow = 'visible';
    el.style.width = 'auto';
    el.style.height = 'auto';
    el.style.maxWidth = 'none';
    el.style.maxHeight = 'none';

    el.style.position = 'static';
    el.style.left = '0';
    el.style.top = '0';
    el.style.transform = 'none';

    return () => {
        el.style.overflow = saved.overflow;
        el.style.width = saved.width;
        el.style.height = saved.height;
        el.style.maxWidth = saved.maxWidth;
        el.style.maxHeight = saved.maxHeight;
        el.style.position = saved.position;
        el.style.left = saved.left;
        el.style.top = saved.top;
        el.style.transform = saved.transform;
    };
}

export function closeSheet(sheet: any): void {
    if (!sheet) return;

    try {
        if (typeof sheet.close === 'function') {
            sheet.close();
        }
    } catch (e) {
        // Ignore close errors
    }
}
