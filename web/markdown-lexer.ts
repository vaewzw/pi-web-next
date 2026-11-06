import { Lexer, type Token } from 'marked';

// Shared across mounted messages and session switches, bounded independently
// of transcript size. Never persisted. Copy top-level inline token objects:
// Marked's loose task-list renderer mutates the first text token. Nested inline
// tokens are read-only in the built-in renderer used by this application.
const cache = new Map<string, { tokens: Token[]; bytes: number }>();
const maxBytes = 8 * 1024 * 1024;
let bytes = 0;

/** Keep the full block lexer for unfinished fences/lists and late definitions.
 * Reuse the expensive inline parse of unchanged paragraphs. Raw HTML and
 * reference definitions use the canonical lexer because they carry context. */
export class CachedMarkdownLexer extends Lexer {
  private depth = 0;
  override inlineTokens(source: string, tokens: Token[] = []): Token[] {
    if (this.depth || tokens.length || this.state.inLink || this.state.inRawBlock
      || !this.options.gfm || this.options.pedantic || this.options.breaks || this.options.extensions
      || source.includes('<') || Object.keys(this.tokens.links).length || source.length > 64 * 1024) {
      return super.inlineTokens(source, tokens);
    }
    const hit = cache.get(source);
    if (hit) {
      cache.delete(source); cache.set(source, hit);
      for (const token of hit.tokens) tokens.push({ ...token });
      return tokens;
    }
    this.depth++;
    try { super.inlineTokens(source, tokens); }
    finally { this.depth--; }
    // Include token objects and nested arrays in a conservative estimate.
    const size = source.length * 24 + 512;
    cache.set(source, { tokens: tokens.map(token => ({ ...token })), bytes: size }); bytes += size;
    while (bytes > maxBytes || cache.size > 2048) {
      const key = cache.keys().next().value!;
      bytes -= cache.get(key)!.bytes; cache.delete(key);
    }
    return tokens;
  }
}
