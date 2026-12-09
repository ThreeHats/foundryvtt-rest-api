export function escapeHtml(value: any): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** Reverses `escapeHtml` and `&nbsp;` only. It is not a general entity decoder. */
export function decodeHtmlEntities(text: string): string {
    return String(text ?? "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;/g, "'")
        .replace(/&apos;/gi, "'")
        // Ampersand last, so "&amp;lt;" decodes to "&lt;" rather than "<".
        .replace(/&amp;/gi, "&");
}

export interface StripHtmlOptions {
    /** Turn `<br>` and closing block tags into newlines instead of spaces. */
    preserveLineBreaks?: boolean;
}

/**
 * HTML fragment to plain text by regex, not by parsing. This is safe only because
 * every caller shows the result as text. Anything bound into HTML needs `escapeHtml`.
 */
export function stripHtml(html: any, options: StripHtmlOptions = {}): string {
    let text = String(html ?? "");

    if (options.preserveLineBreaks) {
        text = text
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, "\n");
    }

    text = decodeHtmlEntities(text.replace(/<[^>]*>/g, options.preserveLineBreaks ? "" : " "));

    if (options.preserveLineBreaks) {
        return text
            .replace(/[ \t]+/g, " ")
            .replace(/\n{2,}/g, "\n")
            .trim();
    }
    return text.replace(/\s+/g, " ").trim();
}

export function htmlExcerpt(html: any, maxLength: number = 200): string {
    const text = stripHtml(html);
    return text.length > maxLength ? `${text.slice(0, maxLength).trimEnd()}…` : text;
}
