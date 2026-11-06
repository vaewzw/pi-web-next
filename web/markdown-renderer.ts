import DOMPurify from 'dompurify';
import { createMarkdownBlocks } from './markdown-blocks';

/** Reuse unchanged DOM, including links and code blocks. A changed suffix is
 * sanitized as one fragment; nothing from the model bypasses DOMPurify. */
export function createMarkdownRenderer(element: HTMLDivElement) {
  const blocks = createMarkdownBlocks();
  let nodes: Node[][] = [];
  let count = 0;
  return {
    update(text: string) {
      const plan = blocks.update(text);
      const from = nodes.length === count ? plan.from : 0;
      if (from === count && from === plan.blocks.length) return;
      const html = plan.blocks.slice(from).map(block => block.html).join('');
      const fragment = DOMPurify.sanitize(html, {
        FORBID_TAGS: ['img', 'style', 'iframe', 'form', 'input'], FORBID_ATTR: ['style'], RETURN_DOM_FRAGMENT: true,
      });
      fragment.querySelectorAll('a').forEach(anchor => { anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; });
      const added: Node[][] = [];
      if (plan.independent) {
        // Marked's built-in top-level blocks each have one outer element.
        // Preserve trailing whitespace too, so textContent stays canonical.
        for (const node of fragment.childNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) added.push([]);
          if (!added.length) added.push([]);
          added[added.length - 1].push(node);
        }
      } else if (plan.blocks.length > from) added.push(Array.from(fragment.childNodes));
      // replaceChildren needs Chrome 86; the build targets Chrome 74.
      if (from === 0) { element.textContent = ''; element.append(fragment); }
      else {
        const firstChanged = nodes[from]?.[0];
        if (firstChanged) {
          const range = document.createRange();
          range.setStartBefore(firstChanged);
          range.setEnd(element, element.childNodes.length);
          range.deleteContents();
        }
        element.append(fragment);
      }
      // Unexpected sanitizer restructuring is safe: next update replaces the
      // full fragment instead of trusting an invalid block-to-node mapping.
      nodes = added.length === plan.blocks.length - from ? [...nodes.slice(0, from), ...added] : [];
      count = plan.blocks.length;
    },
  };
}
