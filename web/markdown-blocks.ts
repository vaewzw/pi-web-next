import { marked, type Token, type TokensList } from 'marked';
import { CachedMarkdownLexer } from './markdown-lexer.js';

interface MarkdownBlock { type: string; raw: string; html: string }
// lexer/parser do not merge a partial options object the way marked.parse does.
const options = { ...marked.defaults, async: false as const, breaks: false };
const independentBlocks = new Set(['paragraph', 'heading', 'code', 'blockquote', 'list', 'table', 'hr']);

/** Re-lexing keeps unfinished lists, fences and late reference definitions
 * correct. Only changed top-level blocks need HTML generation and sanitization.
 * HTML can span Markdown block boundaries, so it uses one canonical fragment.
 */
export function createMarkdownBlocks() {
  let previous: MarkdownBlock[] = [];
  let previousLinks = '';
  // Last lex, kept only when its top-level raws reproduce the text exactly.
  let lexed: { text: string; tokens: TokensList } | undefined;

  /** Streaming appends to a long reply would re-lex the whole text on every
   * update. Instead keep the top-level tokens before a blank line that precedes
   * the last two blocks and re-lex only the tail: a later block can rewrite the
   * one before it (setext heading, table, list item), never one across a blank
   * line and another block. Anything else falls back to a full lex. */
  const lex = (text: string, fresh: boolean): TokensList => {
    let tokens: TokensList | undefined;
    const prior = lexed;
    if (!fresh && prior && !text.includes('\r') && text.startsWith(prior.text) && !Object.keys(prior.tokens.links).length) {
      let cut = prior.tokens.length, blocks = 0;
      while (cut > 0 && !(blocks >= 2 && prior.tokens[cut - 1].type === 'space')) { cut--; if (prior.tokens[cut].type !== 'space') blocks++; }
      if (cut > 0) {
        let offset = 0;
        for (let index = 0; index < cut; index++) offset += prior.tokens[index].raw.length;
        const tail = new CachedMarkdownLexer(options).lex(text.slice(offset));
        if (!Object.keys(tail.links).length) tokens = Object.assign([...prior.tokens.slice(0, cut), ...tail], { links: tail.links });
      }
    }
    tokens ??= new CachedMarkdownLexer(options).lex(text);
    let length = 0;
    for (const token of tokens) length += token.raw.length;
    lexed = length === text.length ? { text, tokens } : undefined;
    return tokens;
  };

  return {
    update(text: string): { blocks: MarkdownBlock[]; from: number; independent: boolean } {
      let tokens = lex(text, false);
      const links = JSON.stringify(tokens.links);
      let html = false;
      if (text.includes('<')) marked.walkTokens(tokens, (token: Token) => { if (token.type === 'html') html = true; });
      const visible = tokens.filter(token => token.type !== 'space');
      const independent = !html && visible.every(token => independentBlocks.has(token.type));
      // The whole-document parse below re-renders every token, and Marked's
      // task-list renderer mutates tokens it renders. Reused tokens were already
      // rendered once, so give that (rare, raw-HTML) path fresh ones.
      if (!independent) tokens = lex(text, true);
      const sources = independent ? visible : [{ type: 'document', raw: text }];
      let from = 0;
      if (links === previousLinks) while (from < Math.min(sources.length, previous.length)
        && sources[from].type === previous[from].type && sources[from].raw === previous[from].raw) from++;
      const blocks = previous.slice(0, from);
      for (let index = from; index < sources.length; index++) {
        const source = sources[index];
        blocks.push({ type: source.type, raw: source.raw,
          html: marked.parser(independent ? [visible[index]] : tokens, options) });
      }
      // A whole-document parse rendered (and may have mutated) every token.
      if (!independent) lexed = undefined;
      previous = blocks; previousLinks = links;
      return { blocks, from, independent };
    },
  };
}
