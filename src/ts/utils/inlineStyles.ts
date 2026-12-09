/**
 * Inlines the document stylesheets into an element as a <style> tag so
 * html-to-image captures them. html-to-image has no base URL, thus it cannot
 * resolve a relative CSS URL such as "fonts/fontawesome/css/all.min.css".
 */
import { ModuleLogger } from "./logger";

const INLINED_MARK = 'data-rest-api-inline';

/** Returns a cleanup function that removes the inlined <style>. */
export async function inlineDocumentStyles(element: HTMLElement): Promise<() => void> {
    const inlinedElements: HTMLStyleElement[] = [];
    const origin = window.location.origin;

    const links = document.querySelectorAll('link[rel="stylesheet"]');
    const fetchPromises = Array.from(links).map(async (link) => {
        const href = link.getAttribute('href');
        if (!href) return '';
        // A screenshot does not need Google Fonts.
        if (href.includes('fonts.googleapis.com')) return '';

        try {
            const fullUrl = href.startsWith('http') ? href
                : href.startsWith('/') ? `${origin}${href}`
                : `${origin}/${href}`;

            const resp = await fetch(fullUrl);
            if (!resp.ok) return '';

            let css = await resp.text();

            // Rewrite relative url() references to absolute
            css = css.replace(/url\(['"]?([^'")]+)['"]?\)/g, (match, url) => {
                if (url.startsWith('http') || url.startsWith('data:') || url.startsWith('#')) return match;
                if (url.startsWith('/')) return `url('${origin}${url}')`;
                // Relative to the directory of the CSS file.
                const cssDir = fullUrl.substring(0, fullUrl.lastIndexOf('/'));
                return `url('${cssDir}/${url}')`;
            });

            return css;
        } catch (e) {
            ModuleLogger.debug(`Failed to fetch CSS: ${href}: ${e}`);
            return '';
        }
    });

    // Not the block of a different open sheet: each call would copy it again.
    const inlineStyles = Array.from(document.querySelectorAll(`style:not([${INLINED_MARK}])`))
        .map(s => s.textContent || '');

    const externalCSS = await Promise.all(fetchPromises);
    const allCSS = [...externalCSS, ...inlineStyles].filter(s => s.length > 0).join('\n');

    if (allCSS.length > 0) {
        const styleEl = document.createElement('style');
        styleEl.setAttribute(INLINED_MARK, '');
        styleEl.textContent = allCSS;
        element.prepend(styleEl);
        inlinedElements.push(styleEl);
    }

    return () => {
        for (const el of inlinedElements) {
            el.remove();
        }
    };
}
