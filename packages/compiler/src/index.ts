// BotivaScript (BVS) compiler: lexer + recursive-descent parser + AST + validator.
// Not regex-based: the source is tokenized and parsed into a real syntax tree.

export interface BvsDiagnostic {
  code: string;
  message: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  hint?: string;
}

export interface TextNode { type: 'text'; value: string; line: number; }
export interface CallNode { type: 'call'; name: string; args: Node[][]; line: number; column: number; }
export interface IfNode {
  type: 'if';
  branches: { cond: Node[]; body: Node[]; line: number }[];
  elseBody: Node[] | null;
  line: number;
}
export interface LoopNode { type: 'loop'; count: Node[]; body: Node[]; line: number; }
export interface WhileNode { type: 'while'; cond: Node[]; body: Node[]; line: number; }
export interface DefineNode { type: 'define'; name: string; params: string[]; body: Node[]; line: number; }

export type Node = TextNode | CallNode | IfNode | LoopNode | WhileNode | DefineNode;

export interface ParsedScript {
  ast: Node[];
  errors: BvsDiagnostic[];
}

const BLOCK_OPENERS = new Set(['if', 'loop', 'while', 'define']);
const TERMINATORS = new Set(['elseif', 'else', 'endif', 'endloop', 'endwhile', 'enddefine']);
const IDENT_RE = /[A-Za-z0-9_]/;

class Lexer {
  i = 0;
  line = 1;
  col = 1;
  constructor(public src: string) {}
  eof(): boolean { return this.i >= this.src.length; }
  peek(offset = 0): string { return this.src[this.i + offset] ?? ''; }
  advance(): string {
    const ch = this.src[this.i++];
    if (ch === '\n') { this.line++; this.col = 1; } else { this.col++; }
    return ch;
  }
  readIdent(): string {
    let out = '';
    while (!this.eof() && IDENT_RE.test(this.peek())) out += this.advance();
    return out;
  }
  skipLineComment(): void {
    while (!this.eof() && this.peek() !== '\n') this.advance();
  }
  skipBlockComment(): void {
    this.advance(); // '/'
    this.advance(); // '*'
    while (!this.eof()) {
      if (this.peek() === '*' && this.peek(1) === '/') { this.advance(); this.advance(); return; }
      this.advance();
    }
  }
}

interface Terminator { name: string; args: Node[][]; line: number; column: number; }

class Parser {
  lex: Lexer;
  errors: BvsDiagnostic[] = [];
  constructor(src: string) { this.lex = new Lexer(src); }

  error(code: string, message: string, line: number, column: number, hint?: string) {
    this.errors.push({ code, message, line, column, severity: 'error', hint });
  }

  isCommentAhead(): 'line' | 'block' | null {
    if (this.lex.peek() === '/' && this.lex.peek(1) === '/') return 'line';
    if (this.lex.peek() === '/' && this.lex.peek(1) === '*') return 'block';
    return null;
  }

  parseProgram(): Node[] {
    const { nodes } = this.parseSequence([]);
    return nodes;
  }

  // Parses a sequence of nodes until a terminator (block end) is found or EOF.
  parseSequence(terminators: string[]): { nodes: Node[]; term: Terminator | null } {
    const nodes: Node[] = [];
    let textBuf = '';
    let textLine = this.lex.line;

    const flushText = () => {
      if (textBuf) { nodes.push({ type: 'text', value: textBuf, line: textLine }); textBuf = ''; }
    };

    while (!this.lex.eof()) {
      const ch = this.lex.peek();

      if (ch === '/' && (this.lex.peek(1) === '/' || this.lex.peek(1) === '*')) {
        const kind = this.isCommentAhead();
        if (kind === 'line') this.lex.skipLineComment(); else this.lex.skipBlockComment();
        continue;
      }

      if (ch !== '$') {
        if (!textBuf) textLine = this.lex.line;
        textBuf += this.lex.advance();
        continue;
      }

      // Look ahead at the function name
      const save = { i: this.lex.i, line: this.lex.line, col: this.lex.col };
      const startLine = this.lex.line;
      const startCol = this.lex.col;
      this.lex.advance(); // '$'
      const name = this.lex.readIdent();
      if (!name) {
        textBuf += '$';
        continue;
      }

      if (terminators.includes(name)) {
        flushText();
        let args: Node[][] = [];
        if (this.lex.peek() === '[') args = this.parseArgs(name, startLine, startCol);
        return { nodes, term: { name, args, line: startLine, column: startCol } };
      }

      if (TERMINATORS.has(name)) {
        flushText();
        this.error('BVS002', `Unexpected $${name}: no matching block opener.`, startLine, startCol, 'Remove the stray terminator or add its $if / $loop / $while / $define block.');
        if (this.lex.peek() === '[') this.parseArgs(name, startLine, startCol);
        continue;
      }

      flushText();
      const node = this.parseBlockOrCall(name, startLine, startCol);
      if (node) nodes.push(node);
      // Defensive: if parseBlockOrCall consumed nothing beyond the name, restore progress guard
      if (this.lex.i === save.i) this.lex.advance();
    }

    flushText();
    return { nodes, term: null };
  }

  parseBlockOrCall(name: string, line: number, column: number): Node | null {
    if (BLOCK_OPENERS.has(name)) {
      const args: Node[][] = this.lex.peek() === '[' ? this.parseArgs(name, line, column) : [];
      if (name === 'if') {
        const branchBody = this.parseSequence(['elseif', 'else', 'endif']);
        const node: IfNode = { type: 'if', branches: [{ cond: args[0] ?? [], body: branchBody.nodes, line }], elseBody: null, line };
        let term = branchBody.term;
        while (term && term.name === 'elseif') {
          const b = this.parseSequence(['elseif', 'else', 'endif']);
          node.branches.push({ cond: term.args[0] ?? [], body: b.nodes, line: term.line });
          term = b.term;
        }
        if (term && term.name === 'else') {
          const b = this.parseSequence(['endif']);
          node.elseBody = b.nodes;
          term = b.term;
        }
        if (!term) this.error('BVS003', '$if block is not closed.', line, column, 'Add $endif at the end of the block.');
        return node;
      }
      if (name === 'loop') {
        const b = this.parseSequence(['endloop']);
        if (!b.term) this.error('BVS003', '$loop block is not closed.', line, column, 'Add $endloop at the end of the block.');
        return { type: 'loop', count: args[0] ?? [], body: b.nodes, line } satisfies LoopNode;
      }
      if (name === 'while') {
        const b = this.parseSequence(['endwhile']);
        if (!b.term) this.error('BVS003', '$while block is not closed.', line, column, 'Add $endwhile at the end of the block.');
        return { type: 'while', cond: args[0] ?? [], body: b.nodes, line } satisfies WhileNode;
      }
      // define
      const fnName = staticText(args[0] ?? []).trim().replace(/[^A-Za-z0-9_]/g, '');
      if (!fnName) this.error('BVS005', '$define requires a function name as first argument.', line, column, 'Example: $define[greet;name]');
      const params = args.slice(1).map((a) => staticText(a).trim()).filter(Boolean);
      const b = this.parseSequence(['enddefine']);
      if (!b.term) this.error('BVS003', '$define block is not closed.', line, column, 'Add $enddefine at the end of the block.');
      return { type: 'define', name: fnName, params, body: b.nodes, line } satisfies DefineNode;
    }

    // Regular function call
    const args = this.lex.peek() === '[' ? this.parseArgs(name, line, column) : [];
    return { type: 'call', name, args, line, column } satisfies CallNode;
  }

  // Parses `[arg1;arg2;...]` where each argument is itself a list of nodes (nested calls allowed).
  parseArgs(fnName: string, fnLine: number, fnCol: number): Node[][] {
    this.lex.advance(); // consume '['
    const args: Node[][] = [];
    let current: Node[] = [];
    let textBuf = '';
    let textLine = this.lex.line;
    let bracketDepth = 0;

    const flush = () => { if (textBuf) { current.push({ type: 'text', value: textBuf, line: textLine }); textBuf = ''; } };

    while (!this.lex.eof()) {
      const ch = this.lex.peek();

      if (ch === '$') {
        const save = { i: this.lex.i, line: this.lex.line, col: this.lex.col };
        this.lex.advance();
        const name = this.lex.readIdent();
        if (!name) { textBuf += '$'; continue; }
        if (TERMINATORS.has(name) || BLOCK_OPENERS.has(name)) {
          this.error('BVS002', `$${name} cannot be used inside the arguments of $${fnName}.`, this.lex.line, this.lex.col, 'Move the block outside the argument list.');
          if (this.lex.peek() === '[') this.parseArgs(name, save.line, save.col);
          continue;
        }
        flush();
        const nestedArgs = this.lex.peek() === '[' ? this.parseArgs(name, save.line, save.col) : [];
        current.push({ type: 'call', name, args: nestedArgs, line: save.line, column: save.col });
        continue;
      }

      if (ch === ']') {
        if (bracketDepth > 0) { bracketDepth--; textBuf += this.lex.advance(); continue; }
        flush();
        this.lex.advance();
        args.push(current);
        return args;
      }

      if (ch === '[') { bracketDepth++; textBuf += this.lex.advance(); continue; }

      if (ch === ';' && bracketDepth === 0) {
        flush();
        args.push(current);
        current = [];
        this.lex.advance();
        continue;
      }

      if (ch === '/' && (this.lex.peek(1) === '/' || this.lex.peek(1) === '*')) {
        // comments are not allowed inside arguments; treat literally.
      }

      if (!textBuf) textLine = this.lex.line;
      textBuf += this.lex.advance();
    }

    this.error('BVS001', `Unclosed argument bracket in $${fnName}[`, fnLine, fnCol, 'Every [ must be closed with ].');
    flush();
    args.push(current);
    return args;
  }
}

export function parse(src: string): ParsedScript {
  const parser = new Parser(src);
  const ast = parser.parseProgram();
  return { ast, errors: parser.errors };
}

export function staticText(nodes: Node[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.type === 'text') out += n.value;
    else if (n.type === 'call') out += `$${n.name}`;
  }
  return out;
}

// ---- Line map for diagnostics ----
export function offsetToLineCol(src: string, offset: number): { line: number; column: number } {
  const upTo = src.slice(0, offset);
  const lines = upTo.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

// ---- Validation ----
export interface ValidationOptions {
  knownFunctions: Set<string>;
  signatures?: Map<string, { min: number; max: number; name: string; requiredPlan?: string }>;
  customFunctions?: Set<string>;
  planTier?: 'free' | 'premium' | 'custom';
  featureAllowed?: (fnName: string) => boolean;
}

export interface ValidationResult {
  ok: boolean;
  errors: BvsDiagnostic[];
  ast: Node[];
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export function validateScript(src: string, opts: ValidationOptions): ValidationResult {
  const { ast, errors } = parse(src);
  const defined = new Set<string>(opts.customFunctions ?? []);
  for (const n of ast) if (n.type === 'define') defined.add(n.name);

  const checkCalls = (nodes: Node[]) => {
    for (const n of nodes) {
      if (n.type === 'call') {
        const isCustom = defined.has(n.name);
        if (!opts.knownFunctions.has(n.name) && !isCustom) {
          let best: string | null = null; let bestD = Infinity;
          for (const k of [...opts.knownFunctions, ...defined]) {
            const d = levenshtein(n.name.toLowerCase(), k.toLowerCase());
            if (d < bestD) { bestD = d; best = k; }
          }
          errors.push({
            code: 'BVS004', message: `Unknown function $${n.name}.`, line: n.line, column: n.column, severity: 'error',
            hint: best && bestD <= 3 ? `Did you mean $${best}?` : 'Open the Wiki to browse all registered functions.',
          });
        } else if (!isCustom && opts.signatures) {
          const sig = opts.signatures.get(n.name);
          if (sig) {
            if (n.args.length < sig.min) {
              errors.push({ code: 'BVS005', message: `$${n.name} expects at least ${sig.min} argument(s) but got ${n.args.length}.`, line: n.line, column: n.column, severity: 'error' });
            } else if (sig.max >= 0 && n.args.length > sig.max) {
              errors.push({ code: 'BVS005', message: `$${n.name} accepts at most ${sig.max} argument(s) but got ${n.args.length}.`, line: n.line, column: n.column, severity: 'error' });
            }
          }
        }
        for (const a of n.args) checkCalls(a);
      } else if (n.type === 'if') {
        for (const b of n.branches) { checkCalls(b.cond); checkCalls(b.body); }
        if (n.elseBody) checkCalls(n.elseBody);
      } else if (n.type === 'loop') { checkCalls(n.count); checkCalls(n.body); }
      else if (n.type === 'while') { checkCalls(n.cond); checkCalls(n.body); }
      else if (n.type === 'define') checkCalls(n.body);
    }
  };
  checkCalls(ast);

  const seenDefine = new Set<string>();
  const dupCheck = (nodes: Node[]) => {
    for (const n of nodes) {
      if (n.type === 'define') {
        if (seenDefine.has(n.name)) errors.push({ code: 'BVS002', message: `Custom function $${n.name} is defined more than once.`, line: n.line, column: 1, severity: 'warning' });
        seenDefine.add(n.name);
        dupCheck(n.body);
      } else if (n.type === 'if') { n.branches.forEach((b) => dupCheck(b.body)); if (n.elseBody) dupCheck(n.elseBody); }
      else if (n.type === 'loop' || n.type === 'while') dupCheck(n.body);
    }
  };
  dupCheck(ast);

  errors.sort((a, b) => a.line - b.line || a.column - b.column);
  return { ok: errors.every((e) => e.severity !== 'error'), errors, ast };
}

export const COMPILER_META = {
  blockOpeners: [...BLOCK_OPENERS],
  terminators: [...TERMINATORS],
  commentSyntax: { line: '//', block: '/* */' },
};
