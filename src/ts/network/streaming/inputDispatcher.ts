/** Maps input events from the API caller onto synthetic DOM events on the sheet
 * element. */

interface InputData {
    action: string;
    x?: number;
    y?: number;
    button?: number;
    deltaX?: number;
    deltaY?: number;
    key?: string;
    code?: string;
    modifiers?: {
        shift?: boolean;
        ctrl?: boolean;
        alt?: boolean;
        meta?: boolean;
    };
}

/** Coordinates are relative to the sheet container. Uses getBoundingClientRect(),
 * which works for offscreen elements. */
function findElementAtPoint(container: HTMLElement, x: number, y: number): HTMLElement {
    const containerRect = container.getBoundingClientRect();
    const absX = containerRect.left + x;
    const absY = containerRect.top + y;

    function walkChildren(el: HTMLElement): HTMLElement {
        const children = el.children;
        // Backwards, so the topmost elements are checked first.
        for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i] as HTMLElement;
            if (!child.getBoundingClientRect) continue;

            const rect = child.getBoundingClientRect();
            if (absX >= rect.left && absX <= rect.right && absY >= rect.top && absY <= rect.bottom) {
                return walkChildren(child);
            }
        }
        return el;
    }

    return walkChildren(container);
}

function buildModifiers(modifiers?: InputData['modifiers']) {
    return {
        shiftKey: modifiers?.shift ?? false,
        ctrlKey: modifiers?.ctrl ?? false,
        altKey: modifiers?.alt ?? false,
        metaKey: modifiers?.meta ?? false,
    };
}

/**
 * v13 ApplicationV2 binds its data-action handlers internally, so those elements
 * ignore synthetic events and must be driven directly. Matching on every action
 * element's rect also catches the absolutely positioned ones (vertical tabs at
 * left:100%) that findElementAtPoint misses.
 */
async function tryHandleActionByCoords(sheetElement: HTMLElement, x: number, y: number, sheet?: any): Promise<boolean> {
    const containerRect = sheetElement.getBoundingClientRect();
    const absX = containerRect.left + x;
    const absY = containerRect.top + y;

    const actionEls = sheetElement.querySelectorAll('[data-action]');
    for (let i = actionEls.length - 1; i >= 0; i--) {
        const el = actionEls[i] as HTMLElement;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (absX >= rect.left && absX <= rect.right && absY >= rect.top && absY <= rect.bottom) {
            return handleActionElement(el, sheetElement, sheet);
        }
    }
    return false;
}

async function handleActionElement(actionEl: HTMLElement, sheetElement: HTMLElement, sheet?: any): Promise<boolean> {
    const action = actionEl.getAttribute('data-action');

    if (action === 'tab') {
        const tabName = actionEl.getAttribute('data-tab');
        const groupName = actionEl.getAttribute('data-group') || 'primary';
        if (!tabName) return false;

        if (sheet && typeof sheet.changeTab === 'function') {
            // v13 ApplicationV2 changeTab is async: it triggers a re-render.
            const result = sheet.changeTab(tabName, groupName);
            if (result instanceof Promise) {
                await result;
            }
            await new Promise<void>(r => setTimeout(r, 100));
            return true;
        }

        // Fallback: toggle the active classes by hand.
        const nav = actionEl.closest('nav.tabs');
        if (nav) {
            nav.querySelectorAll('.item').forEach(el => el.classList.remove('active'));
            actionEl.classList.add('active');
        }
        const container = sheetElement.querySelector(`.tab[data-tab="${tabName}"][data-group="${groupName}"]`) as HTMLElement
            || sheetElement.querySelector(`.tab[data-tab="${tabName}"]`) as HTMLElement;
        if (container) {
            const parent = container.parentElement;
            if (parent) {
                parent.querySelectorAll(':scope > .tab').forEach(el => el.classList.remove('active'));
            }
            container.classList.add('active');
        }
        return true;
    }

    return false;
}

async function tryHandleAction(target: HTMLElement, sheetElement: HTMLElement, sheet?: any): Promise<boolean> {
    const actionEl = target.closest('[data-action]') as HTMLElement | null;
    if (!actionEl || !sheetElement.contains(actionEl)) return false;
    return handleActionElement(actionEl, sheetElement, sheet);
}

/** Fires the full chain a browser would: pointerdown, mousedown, pointerup, mouseup,
 * click. v13 data-action elements are handled directly instead. */
async function dispatchClickSequence(sheetElement: HTMLElement, data: InputData, isDblClick = false, sheet?: any): Promise<void> {
    const x = data.x ?? 0;
    const y = data.y ?? 0;
    const target = findElementAtPoint(sheetElement, x, y);

    if (await tryHandleActionByCoords(sheetElement, x, y, sheet)) {
        return;
    }

    if (await tryHandleAction(target, sheetElement, sheet)) {
        return;
    }

    const containerRect = sheetElement.getBoundingClientRect();
    const clientX = containerRect.left + x;
    const clientY = containerRect.top + y;

    const mods = buildModifiers(data.modifiers);
    const button = data.button ?? 0;

    const commonInit = {
        clientX,
        clientY,
        screenX: clientX,
        screenY: clientY,
        button,
        bubbles: true,
        cancelable: true,
        ...mods,
    };

    target.dispatchEvent(new PointerEvent('pointerdown', { ...commonInit, buttons: 1, pointerId: 1, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mousedown', { ...commonInit, buttons: 1 }));
    target.dispatchEvent(new PointerEvent('pointerup', { ...commonInit, buttons: 0, pointerId: 1, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mouseup', { ...commonInit, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...commonInit, buttons: 0 }));

    if (isDblClick) {
        target.dispatchEvent(new MouseEvent('dblclick', { ...commonInit, buttons: 0 }));
    }

    if (typeof target.focus === 'function' && (
        target.tagName === 'INPUT' || target.tagName === 'SELECT' ||
        target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON' ||
        target.tagName === 'A' || target.getAttribute('tabindex') !== null
    )) {
        target.focus();
    }
}

function dispatchSingleMouseEvent(sheetElement: HTMLElement, data: InputData): void {
    const x = data.x ?? 0;
    const y = data.y ?? 0;
    const target = findElementAtPoint(sheetElement, x, y);

    const containerRect = sheetElement.getBoundingClientRect();
    const clientX = containerRect.left + x;
    const clientY = containerRect.top + y;

    const eventInit: MouseEventInit = {
        clientX,
        clientY,
        screenX: clientX,
        screenY: clientY,
        button: data.button ?? 0,
        buttons: data.action === 'mousedown' ? 1 : 0,
        bubbles: true,
        cancelable: true,
        ...buildModifiers(data.modifiers),
    };

    const pointerInit = {
        ...eventInit,
        pointerId: 1,
        pointerType: 'mouse' as const,
    };

    if (data.action === 'mousedown') {
        target.dispatchEvent(new PointerEvent('pointerdown', pointerInit));
    } else if (data.action === 'mouseup') {
        target.dispatchEvent(new PointerEvent('pointerup', pointerInit));
    }

    target.dispatchEvent(new MouseEvent(data.action, eventInit));
}

/** Browsers block scrolling from a synthetic WheelEvent, thus scroll the container
 * directly. */
function dispatchScrollEvent(sheetElement: HTMLElement, data: InputData): void {
    const deltaX = data.deltaX ?? 0;
    const deltaY = data.deltaY ?? 0;

    // Common Foundry sheet scroll containers, outermost last.
    const scrollTargets = [
        sheetElement.querySelector('.window-content'),
        sheetElement.querySelector('.sheet-body'),
        sheetElement.querySelector('[data-group].active'),
        sheetElement.querySelector('.tab.active'),
        sheetElement,
    ];

    for (const target of scrollTargets) {
        if (!target) continue;
        const el = target as HTMLElement;
        if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
            el.scrollBy({ left: deltaX, top: deltaY });
            return;
        }
    }
}

function dispatchKeyEvent(sheetElement: HTMLElement, data: InputData): void {
    let target: HTMLElement = sheetElement;
    if (document.activeElement && sheetElement.contains(document.activeElement)) {
        target = document.activeElement as HTMLElement;
    }

    const eventInit: KeyboardEventInit = {
        key: data.key ?? '',
        code: data.code ?? '',
        bubbles: true,
        cancelable: true,
        ...buildModifiers(data.modifiers),
    };

    const event = new KeyboardEvent(data.action, eventInit);
    target.dispatchEvent(event);
}

/** `sheet` is the Foundry app instance, used for direct API calls such as changeTab. */
export async function dispatchInput(sheetElement: HTMLElement, data: InputData, sheet?: any): Promise<void> {
    switch (data.action) {
        case 'click':
            await dispatchClickSequence(sheetElement, data, false, sheet);
            break;
        case 'dblclick':
            await dispatchClickSequence(sheetElement, data, true, sheet);
            break;
        case 'mousedown':
        case 'mouseup':
        case 'contextmenu':
            dispatchSingleMouseEvent(sheetElement, data);
            break;
        case 'scroll':
            dispatchScrollEvent(sheetElement, data);
            break;
        case 'keydown':
        case 'keyup':
            dispatchKeyEvent(sheetElement, data);
            break;
        default:
            throw new Error(`Unknown input action: '${data.action}'. Use click, dblclick, mousedown, mouseup, contextmenu, scroll, keydown or keyup`);
    }
}
