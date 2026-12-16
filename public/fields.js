import { renderMarkdown, renderInlineMarkdown } from './markdown.js';

// The title is one line, so it never shows blocks. Empty text gives '' so the view can show its placeholder.
export const fieldViewHtml = (field, text) => (field === 'title' ? renderInlineMarkdown(text) : renderMarkdown(text));
