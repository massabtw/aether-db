/**
 * AetherDB SQL Compiler, Cost-Based Optimizer (CBO) & Volcano Execution Engine
 *
 * Implements:
 * - Complete SQL Lexer & Recursive-Descent AST Parser (multi-statement, DDL, DML,
 *   JOINs, GROUP BY / aggregates, WHERE predicates, vector `<->`, EXPLAIN [ANALYZE],
 *   MVCC transactions, VACUUM, CHECKPOINT)
 * - Cost-Based Optimizer choosing HnswVectorScan, IndexSeek, IndexRangeScan, SeqScan,
 *   HashJoin, and NestedLoopJoin
 * - Pull-based Volcano Iterator Execution Engine over 4KB Slotted Pages & BufferPoolManager
 * - Unified `AetherDatabase` facade coordinating storage, indexes, MVCC, and ARIES recovery
 */

import { BTreeIndex, compareBTreeKeys } from './btree';
import { BufferPoolManager, VirtualDisk } from './bufferPool';
import {
  cosineDistance,
  DEFAULT_VECTOR_DIM,
  dotProduct,
  generateDeterministicEmbedding,
  HnswVectorIndex,
  l2Distance,
} from './hnswVector';
import {
  type CrashSimulationResult,
  TransactionAndRecoveryManager,
  type VacuumResult,
} from './mvccAndWal';
import {
  type AriesRecoveryReport,
  type BTreeKey,
  type BTreeSnapshot,
  type BTreeTraversalTrace,
  type BufferPoolMetrics,
  type CatalogSnapshot,
  type ColumnDef,
  type ColumnType,
  type ExplainNode,
  type HnswSearchTrace,
  type HnswSnapshot,
  type IndexDef,
  type IndexType,
  PAGE_SIZE,
  type PageInspectionReport,
  PageType,
  type QueryExecutionResult,
  type Snapshot,
  type SqlCommandType,
  type SqlValue,
  type TableSchema,
  type TransactionInfo,
  type TupleId,
  type TupleRecord,
  type VectorDistanceMetric,
  type WalRecord,
} from './types';

// ============================================================================
// 1. Lexer
// ============================================================================

type TokenKind =
  | 'IDENT'
  | 'STRING'
  | 'NUMBER'
  | 'OPERATOR'
  | 'PUNCT'
  | 'SEMICOLON'
  | 'EOF';

interface Token {
  kind: TokenKind;
  value: string;
  upper: string;
  pos: number;
}

const HARD_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'OUTER',
  'ON',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'ASC',
  'DESC',
  'LIMIT',
  'OFFSET',
  'AS',
  'AND',
  'OR',
  'NOT',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'IN',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'DROP',
  'TABLE',
  'INDEX',
  'UNIQUE',
  'USING',
  'IF',
  'EXISTS',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'ABORT',
  'VACUUM',
  'CHECKPOINT',
  'EXPLAIN',
  'ANALYZE',
  'DISTINCT',
]);

function tokenizeSql(sql: string): Token[] {
  const tokens: Token[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment --
    if (ch === '-' && i + 1 < len && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && i + 1 < len && sql[i + 1] === '*') {
      i += 2;
      while (i + 1 < len && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i++;
      }
      if (i + 1 >= len) {
        throw new Error('Unterminated block comment');
      }
      i += 2;
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      const start = i;
      i++;
      let out = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        if (sql[i] === '\\' && i + 1 < len) {
          const next = sql[i + 1];
          if (next === "'" || next === '\\') {
            out += next;
            i += 2;
            continue;
          }
          if (next === 'n') {
            out += '\n';
            i += 2;
            continue;
          }
          if (next === 't') {
            out += '\t';
            i += 2;
            continue;
          }
        }
        out += sql[i];
        i++;
      }
      if (!closed) {
        throw new Error(`Unterminated string literal at position ${start}`);
      }
      tokens.push({ kind: 'STRING', value: out, upper: out, pos: start });
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      let out = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === quote) {
          if (i + 1 < len && sql[i + 1] === quote) {
            out += quote;
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        out += sql[i];
        i++;
      }
      if (!closed) {
        throw new Error(`Unterminated quoted identifier at position ${start}`);
      }
      tokens.push({
        kind: 'IDENT',
        value: out,
        upper: out.toUpperCase(),
        pos: start,
      });
      continue;
    }

    // Vector distance operator <->
    if (
      ch === '<' &&
      i + 2 < len &&
      sql[i + 1] === '-' &&
      sql[i + 2] === '>'
    ) {
      tokens.push({ kind: 'OPERATOR', value: '<->', upper: '<->', pos: i });
      i += 3;
      continue;
    }

    // Two-char comparison operators
    if (i + 1 < len) {
      const two = sql.slice(i, i + 2);
      if (two === '!=' || two === '<>' || two === '<=' || two === '>=') {
        tokens.push({ kind: 'OPERATOR', value: two, upper: two, pos: i });
        i += 2;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(sql[i + 1]))) {
      const start = i;
      while (i < len && /[0-9]/.test(sql[i])) i++;
      if (i < len && sql[i] === '.') {
        i++;
        while (i < len && /[0-9]/.test(sql[i])) i++;
      }
      if (i < len && (sql[i] === 'e' || sql[i] === 'E')) {
        const expPos = i;
        i++;
        if (i < len && (sql[i] === '+' || sql[i] === '-')) i++;
        if (i < len && /[0-9]/.test(sql[i])) {
          while (i < len && /[0-9]/.test(sql[i])) i++;
        } else {
          i = expPos;
        }
      }
      const numStr = sql.slice(start, i);
      tokens.push({ kind: 'NUMBER', value: numStr, upper: numStr, pos: start });
      continue;
    }

    // Identifiers / keywords
    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < len && /[a-zA-Z0-9_$]/.test(sql[i])) i++;
      const ident = sql.slice(start, i);
      tokens.push({
        kind: 'IDENT',
        value: ident,
        upper: ident.toUpperCase(),
        pos: start,
      });
      continue;
    }

    if (ch === ';') {
      tokens.push({ kind: 'SEMICOLON', value: ';', upper: ';', pos: i });
      i++;
      continue;
    }

    if ('(),.[].'.includes(ch) || ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ',' || ch === '.') {
      tokens.push({ kind: 'PUNCT', value: ch, upper: ch, pos: i });
      i++;
      continue;
    }

    if ('=<>+-*/'.includes(ch)) {
      tokens.push({ kind: 'OPERATOR', value: ch, upper: ch, pos: i });
      i++;
      continue;
    }

    throw new Error(`Unexpected character '${ch}' at position ${i}`);
  }

  tokens.push({ kind: 'EOF', value: '', upper: '', pos: len });
  return tokens;
}

// ============================================================================
// 2. AST Definitions & Recursive-Descent Parser
// ============================================================================

type ExprAst =
  | { kind: 'literal'; value: SqlValue }
  | { kind: 'vectorLiteral'; elements: ExprAst[] }
  | { kind: 'column'; table?: string; name: string }
  | {
      kind: 'binary';
      op:
        | 'OR'
        | 'AND'
        | '='
        | '!='
        | '<'
        | '<='
        | '>'
        | '>='
        | 'LIKE'
        | 'ILIKE'
        | '+'
        | '-'
        | '*'
        | '/'
        | '<->';
      left: ExprAst;
      right: ExprAst;
    }
  | { kind: 'unary'; op: 'NOT' | '-' | '+'; operand: ExprAst }
  | {
      kind: 'between';
      expr: ExprAst;
      low: ExprAst;
      high: ExprAst;
      negated: boolean;
    }
  | { kind: 'isNull'; expr: ExprAst; negated: boolean }
  | { kind: 'in'; expr: ExprAst; items: ExprAst[]; negated: boolean }
  | {
      kind: 'aggregate';
      func: 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
      arg: ExprAst | '*';
      distinct: boolean;
    };

type SelectItemAst =
  | { kind: 'star'; table?: string }
  | { kind: 'expr'; expr: ExprAst; alias?: string; rawLabel: string };

interface JoinClauseAst {
  joinType: 'INNER' | 'LEFT';
  tableName: string;
  alias?: string;
  onExpr: ExprAst;
}

interface OrderByItemAst {
  expr: ExprAst;
  direction: 'ASC' | 'DESC';
}

interface SelectStmtAst {
  kind: 'SELECT';
  distinct: boolean;
  items: SelectItemAst[];
  fromTable: string;
  fromAlias?: string;
  joins: JoinClauseAst[];
  where?: ExprAst;
  groupBy: ExprAst[];
  having?: ExprAst;
  orderBy: OrderByItemAst[];
  limit?: number;
  offset?: number;
}

interface CreateTableStmtAst {
  kind: 'CREATE_TABLE';
  ifNotExists: boolean;
  tableName: string;
  columns: ColumnDef[];
}

interface DropTableStmtAst {
  kind: 'DROP_TABLE';
  ifExists: boolean;
  tableName: string;
}

interface CreateIndexStmtAst {
  kind: 'CREATE_INDEX';
  unique: boolean;
  ifNotExists: boolean;
  indexName: string;
  tableName: string;
  columnName: string;
  indexType?: IndexType;
  order?: number;
}

interface InsertStmtAst {
  kind: 'INSERT';
  tableName: string;
  columns?: string[];
  rows: ExprAst[][];
}

interface UpdateStmtAst {
  kind: 'UPDATE';
  tableName: string;
  alias?: string;
  assignments: Array<{ column: string; expr: ExprAst }>;
  where?: ExprAst;
}

interface DeleteStmtAst {
  kind: 'DELETE';
  tableName: string;
  alias?: string;
  where?: ExprAst;
}

interface SimpleTxStmtAst {
  kind: 'BEGIN' | 'COMMIT' | 'ROLLBACK' | 'CHECKPOINT';
}

interface VacuumStmtAst {
  kind: 'VACUUM';
  tableName?: string;
}

interface ExplainStmtAst {
  kind: 'EXPLAIN';
  analyze: boolean;
  query: SelectStmtAst;
}

type StatementAst =
  | SelectStmtAst
  | CreateTableStmtAst
  | DropTableStmtAst
  | CreateIndexStmtAst
  | InsertStmtAst
  | UpdateStmtAst
  | DeleteStmtAst
  | SimpleTxStmtAst
  | VacuumStmtAst
  | ExplainStmtAst;

const AGG_NAMES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);

class SqlParser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx];
  }

  private consume(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return tok;
  }

  private isKeyword(tok: Token, kw: string): boolean {
    return tok.kind === 'IDENT' && tok.upper === kw;
  }

  private matchKeyword(kw: string): boolean {
    if (this.isKeyword(this.peek(), kw)) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectKeyword(kw: string): Token {
    const tok = this.peek();
    if (!this.isKeyword(tok, kw)) {
      throw new Error(`Expected keyword '${kw}', got '${tok.value || 'EOF'}' at pos ${tok.pos}`);
    }
    return this.consume();
  }

  private matchPunct(p: string): boolean {
    const tok = this.peek();
    if (tok.kind === 'PUNCT' && tok.value === p) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectPunct(p: string): Token {
    const tok = this.peek();
    if (tok.kind !== 'PUNCT' || tok.value !== p) {
      throw new Error(`Expected '${p}', got '${tok.value || 'EOF'}' at pos ${tok.pos}`);
    }
    return this.consume();
  }

  private matchOperator(op: string): boolean {
    const tok = this.peek();
    if (tok.kind === 'OPERATOR' && tok.value === op) {
      this.consume();
      return true;
    }
    return false;
  }

  private expectIdent(allowHardKeywords = false): string {
    const tok = this.peek();
    if (tok.kind === 'IDENT') {
      if (!allowHardKeywords && HARD_KEYWORDS.has(tok.upper)) {
        throw new Error(`Unexpected keyword '${tok.value}' at pos ${tok.pos}`);
      }
      this.consume();
      return tok.value;
    }
    throw new Error(`Expected identifier, got '${tok.value || 'EOF'}' at pos ${tok.pos}`);
  }

  private parseAliasOptional(): string | undefined {
    if (this.matchKeyword('AS')) {
      return this.expectIdent(true);
    }
    const tok = this.peek();
    if (tok.kind === 'IDENT' && !HARD_KEYWORDS.has(tok.upper)) {
      this.consume();
      return tok.value;
    }
    return undefined;
  }

  parseStatements(): StatementAst[] {
    const stmts: StatementAst[] = [];
    while (this.peek().kind !== 'EOF') {
      while (this.peek().kind === 'SEMICOLON') {
        this.consume();
      }
      if (this.peek().kind === 'EOF') break;
      stmts.push(this.parseStatement());
      if (this.peek().kind === 'SEMICOLON') {
        while (this.peek().kind === 'SEMICOLON') {
          this.consume();
        }
      } else if (this.peek().kind !== 'EOF') {
        const tok = this.peek();
        throw new Error(
          `Unexpected token '${tok.value}' at pos ${tok.pos} (missing ';'?)`
        );
      }
    }
    return stmts;
  }

  private parseStatement(): StatementAst {
    const tok = this.peek();
    if (tok.kind !== 'IDENT') {
      throw new Error(`Unexpected token '${tok.value}' at pos ${tok.pos}`);
    }

    switch (tok.upper) {
      case 'CREATE':
        return this.parseCreate();
      case 'DROP':
        return this.parseDrop();
      case 'INSERT':
        return this.parseInsert();
      case 'SELECT':
        return this.parseSelect();
      case 'UPDATE':
        return this.parseUpdate();
      case 'DELETE':
        return this.parseDelete();
      case 'BEGIN':
        this.consume();
        this.matchKeyword('TRANSACTION');
        return { kind: 'BEGIN' };
      case 'COMMIT':
        this.consume();
        this.matchKeyword('TRANSACTION');
        return { kind: 'COMMIT' };
      case 'ROLLBACK':
      case 'ABORT':
        this.consume();
        this.matchKeyword('TRANSACTION');
        return { kind: 'ROLLBACK' };
      case 'VACUUM':
        return this.parseVacuum();
      case 'CHECKPOINT':
        this.consume();
        return { kind: 'CHECKPOINT' };
      case 'EXPLAIN':
        return this.parseExplain();
      default:
        throw new Error(`Unsupported SQL command '${tok.value}' at pos ${tok.pos}`);
    }
  }

  private parseCreate(): StatementAst {
    this.expectKeyword('CREATE');
    if (this.matchKeyword('TABLE')) {
      return this.parseCreateTable();
    }
    let unique = false;
    if (this.matchKeyword('UNIQUE')) {
      unique = true;
    }
    if (this.matchKeyword('INDEX')) {
      return this.parseCreateIndex(unique);
    }
    throw new Error(`Expected TABLE or INDEX after CREATE at pos ${this.peek().pos}`);
  }

  private parseCreateTable(): CreateTableStmtAst {
    let ifNotExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const tableName = this.expectIdent(false);
    this.expectPunct('(');

    const columns: ColumnDef[] = [];
    const tablePrimaryKeys: string[] = [];

    do {
      if (this.matchKeyword('PRIMARY')) {
        this.expectKeyword('KEY');
        this.expectPunct('(');
        tablePrimaryKeys.push(this.expectIdent(true));
        this.expectPunct(')');
        continue;
      }

      const colName = this.expectIdent(true);
      const colTypeToken = this.expectIdent(true).toUpperCase();
      let colType: ColumnType;
      let dimensions: number | undefined;

      switch (colTypeToken) {
        case 'INT':
        case 'INTEGER':
        case 'BIGINT':
        case 'SMALLINT':
        case 'SERIAL':
          colType = 'INT';
          break;
        case 'FLOAT':
        case 'REAL':
        case 'DOUBLE':
        case 'NUMERIC':
        case 'DECIMAL':
          colType = 'FLOAT';
          if (colTypeToken === 'DOUBLE' && this.isKeyword(this.peek(), 'PRECISION')) {
            this.consume();
          }
          break;
        case 'TEXT':
        case 'VARCHAR':
        case 'CHAR':
        case 'STRING':
          colType = 'TEXT';
          if (this.matchPunct('(')) {
            const lenTok = this.consume();
            if (lenTok.kind !== 'NUMBER') {
              throw new Error(`Expected length number in ${colTypeToken}(...)`);
            }
            this.expectPunct(')');
          }
          break;
        case 'BOOLEAN':
        case 'BOOL':
          colType = 'BOOLEAN';
          break;
        case 'VECTOR':
          colType = 'VECTOR';
          if (this.matchPunct('(')) {
            const dimTok = this.consume();
            if (dimTok.kind !== 'NUMBER') {
              throw new Error(`Expected dimension integer in VECTOR(dim)`);
            }
            const parsedDim = Number(dimTok.value);
            if (!Number.isInteger(parsedDim) || parsedDim < 1 || parsedDim > 4096) {
              throw new Error(
                `VECTOR(dim) dimension must be an integer between 1 and 4096, received ${dimTok.value}`
              );
            }
            dimensions = parsedDim;
            this.expectPunct(')');
          } else {
            dimensions = DEFAULT_VECTOR_DIM;
          }
          break;
        default:
          throw new Error(`Unsupported column type '${colTypeToken}'`);
      }

      let primaryKey = false;
      let nullable = true;
      let defaultValue: SqlValue | undefined;

      while (true) {
        if (this.matchKeyword('PRIMARY')) {
          this.expectKeyword('KEY');
          primaryKey = true;
          nullable = false;
        } else if (this.matchKeyword('NOT')) {
          this.expectKeyword('NULL');
          nullable = false;
        } else if (this.matchKeyword('NULL')) {
          nullable = true;
        } else if (this.matchKeyword('DEFAULT')) {
          const defExpr = this.parsePrimary();
          if (defExpr.kind === 'literal') {
            defaultValue = defExpr.value;
          } else {
            throw new Error('DEFAULT value must be a literal');
          }
        } else {
          break;
        }
      }

      columns.push({
        name: colName,
        type: colType,
        nullable,
        primaryKey,
        dimensions,
        defaultValue,
      });
    } while (this.matchPunct(','));

    this.expectPunct(')');

    for (const pk of tablePrimaryKeys) {
      const col = columns.find((c) => c.name.toLowerCase() === pk.toLowerCase());
      if (!col) {
        throw new Error(`PRIMARY KEY column '${pk}' does not exist in table '${tableName}'`);
      }
      col.primaryKey = true;
      col.nullable = false;
    }

    return {
      kind: 'CREATE_TABLE',
      ifNotExists,
      tableName,
      columns,
    };
  }

  private parseDrop(): DropTableStmtAst {
    this.expectKeyword('DROP');
    this.expectKeyword('TABLE');
    let ifExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('EXISTS');
      ifExists = true;
    }
    const tableName = this.expectIdent(false);
    return { kind: 'DROP_TABLE', ifExists, tableName };
  }

  private parseCreateIndex(unique: boolean): CreateIndexStmtAst {
    let ifNotExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const indexName = this.expectIdent(false);
    this.expectKeyword('ON');
    const tableName = this.expectIdent(false);
    this.expectPunct('(');
    const columnName = this.expectIdent(true);
    this.expectPunct(')');

    let indexType: IndexType | undefined;
    if (this.matchKeyword('USING')) {
      const method = this.expectIdent(true).toUpperCase();
      if (method === 'BTREE') indexType = 'BTREE';
      else if (method === 'HNSW') indexType = 'HNSW';
      else throw new Error(`Unsupported index type '${method}', expected BTREE or HNSW`);
    }

    let order: number | undefined;
    if (this.isKeyword(this.peek(), 'ORDER')) {
      this.consume();
      this.matchOperator('=');
      const numTok = this.consume();
      if (numTok.kind !== 'NUMBER') {
        throw new Error(`Expected integer order after ORDER`);
      }
      order = Math.max(4, Math.min(8, Math.floor(Number(numTok.value))));
    }

    return {
      kind: 'CREATE_INDEX',
      unique,
      ifNotExists,
      indexName,
      tableName,
      columnName,
      indexType,
      order,
    };
  }

  private parseInsert(): InsertStmtAst {
    this.expectKeyword('INSERT');
    this.expectKeyword('INTO');
    const tableName = this.expectIdent(false);

    let columns: string[] | undefined;
    if (this.matchPunct('(')) {
      columns = [];
      do {
        columns.push(this.expectIdent(true));
      } while (this.matchPunct(','));
      this.expectPunct(')');
    }

    this.expectKeyword('VALUES');
    const rows: ExprAst[][] = [];
    do {
      this.expectPunct('(');
      const tupleVals: ExprAst[] = [];
      do {
        tupleVals.push(this.parseExpr());
      } while (this.matchPunct(','));
      this.expectPunct(')');
      rows.push(tupleVals);
    } while (this.matchPunct(','));

    return { kind: 'INSERT', tableName, columns, rows };
  }

  private parseSelect(): SelectStmtAst {
    this.expectKeyword('SELECT');
    const distinct = this.matchKeyword('DISTINCT');

    const items: SelectItemAst[] = [];
    do {
      if (this.matchOperator('*')) {
        items.push({ kind: 'star' });
      } else if (
        this.peek(0).kind === 'IDENT' &&
        this.peek(1).kind === 'PUNCT' &&
        this.peek(1).value === '.' &&
        this.peek(2).kind === 'OPERATOR' &&
        this.peek(2).value === '*'
      ) {
        const tbl = this.consume().value;
        this.consume(); // .
        this.consume(); // *
        items.push({ kind: 'star', table: tbl });
      } else {
        const startPos = this.peek().pos;
        const expr = this.parseExpr();
        const endPos = this.peek().pos;
        const alias = this.parseAliasOptional();
        const rawLabel = formatExprLabel(expr, startPos, endPos);
        items.push({ kind: 'expr', expr, alias, rawLabel });
      }
    } while (this.matchPunct(','));

    this.expectKeyword('FROM');
    const fromTable = this.expectIdent(false);
    const fromAlias = this.parseAliasOptional();

    const joins: JoinClauseAst[] = [];
    while (
      this.isKeyword(this.peek(), 'JOIN') ||
      this.isKeyword(this.peek(), 'INNER') ||
      this.isKeyword(this.peek(), 'LEFT')
    ) {
      let joinType: 'INNER' | 'LEFT' = 'INNER';
      if (this.matchKeyword('LEFT')) {
        this.matchKeyword('OUTER');
        joinType = 'LEFT';
      } else {
        this.matchKeyword('INNER');
      }
      this.expectKeyword('JOIN');
      const joinTable = this.expectIdent(false);
      const joinAlias = this.parseAliasOptional();
      this.expectKeyword('ON');
      const onExpr = this.parseExpr();
      joins.push({
        joinType,
        tableName: joinTable,
        alias: joinAlias,
        onExpr,
      });
    }

    let where: ExprAst | undefined;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }

    const groupBy: ExprAst[] = [];
    if (this.matchKeyword('GROUP')) {
      this.expectKeyword('BY');
      do {
        groupBy.push(this.parseExpr());
      } while (this.matchPunct(','));
    }

    let having: ExprAst | undefined;
    if (this.matchKeyword('HAVING')) {
      having = this.parseExpr();
    }

    const orderBy: OrderByItemAst[] = [];
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY');
      do {
        const expr = this.parseExpr();
        let direction: 'ASC' | 'DESC' = 'ASC';
        if (this.matchKeyword('DESC')) {
          direction = 'DESC';
        } else {
          this.matchKeyword('ASC');
        }
        orderBy.push({ expr, direction });
      } while (this.matchPunct(','));
    }

    let limit: number | undefined;
    if (this.matchKeyword('LIMIT')) {
      const tok = this.consume();
      if (tok.kind !== 'NUMBER') {
        throw new Error(`Expected numeric LIMIT, got '${tok.value}'`);
      }
      limit = Math.max(0, Math.floor(Number(tok.value)));
    }

    let offset: number | undefined;
    if (this.matchKeyword('OFFSET')) {
      const tok = this.consume();
      if (tok.kind !== 'NUMBER') {
        throw new Error(`Expected numeric OFFSET, got '${tok.value}'`);
      }
      offset = Math.max(0, Math.floor(Number(tok.value)));
    }

    return {
      kind: 'SELECT',
      distinct,
      items,
      fromTable,
      fromAlias,
      joins,
      where,
      groupBy,
      having,
      orderBy,
      limit,
      offset,
    };
  }

  private parseUpdate(): UpdateStmtAst {
    this.expectKeyword('UPDATE');
    const tableName = this.expectIdent(false);
    const alias = !this.isKeyword(this.peek(), 'SET')
      ? this.parseAliasOptional()
      : undefined;
    this.expectKeyword('SET');

    const assignments: Array<{ column: string; expr: ExprAst }> = [];
    do {
      const column = this.expectIdent(true);
      if (!this.matchOperator('=')) {
        throw new Error(`Expected '=' in UPDATE SET clause at pos ${this.peek().pos}`);
      }
      const expr = this.parseExpr();
      assignments.push({ column, expr });
    } while (this.matchPunct(','));

    let where: ExprAst | undefined;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }

    return { kind: 'UPDATE', tableName, alias, assignments, where };
  }

  private parseDelete(): DeleteStmtAst {
    this.expectKeyword('DELETE');
    this.expectKeyword('FROM');
    const tableName = this.expectIdent(false);
    const alias = !this.isKeyword(this.peek(), 'WHERE') &&
      this.peek().kind !== 'SEMICOLON' &&
      this.peek().kind !== 'EOF'
      ? this.parseAliasOptional()
      : undefined;

    let where: ExprAst | undefined;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }

    return { kind: 'DELETE', tableName, alias, where };
  }

  private parseVacuum(): VacuumStmtAst {
    this.expectKeyword('VACUUM');
    let tableName: string | undefined;
    if (this.peek().kind === 'IDENT' && !HARD_KEYWORDS.has(this.peek().upper)) {
      tableName = this.consume().value;
    }
    return { kind: 'VACUUM', tableName };
  }

  private parseExplain(): ExplainStmtAst {
    this.expectKeyword('EXPLAIN');
    const analyze = this.matchKeyword('ANALYZE');
    const query = this.parseSelect();
    return { kind: 'EXPLAIN', analyze, query };
  }

  // Expression parsing (lowest -> highest precedence)
  private parseExpr(): ExprAst {
    return this.parseOr();
  }

  private parseOr(): ExprAst {
    let left = this.parseAnd();
    while (this.matchKeyword('OR')) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'OR', left, right };
    }
    return left;
  }

  private parseAnd(): ExprAst {
    let left = this.parseNot();
    while (this.matchKeyword('AND')) {
      const right = this.parseNot();
      left = { kind: 'binary', op: 'AND', left, right };
    }
    return left;
  }

  private parseNot(): ExprAst {
    if (this.matchKeyword('NOT')) {
      return { kind: 'unary', op: 'NOT', operand: this.parseNot() };
    }
    return this.parsePredicate();
  }

  private parsePredicate(): ExprAst {
    const left = this.parseAdditive();

    // IS [NOT] NULL
    if (this.matchKeyword('IS')) {
      const negated = this.matchKeyword('NOT');
      this.expectKeyword('NULL');
      return { kind: 'isNull', expr: left, negated };
    }

    // [NOT] BETWEEN / IN / LIKE / ILIKE
    let negated = false;
    if (
      this.isKeyword(this.peek(), 'NOT') &&
      (this.isKeyword(this.peek(1), 'BETWEEN') ||
        this.isKeyword(this.peek(1), 'IN') ||
        this.isKeyword(this.peek(1), 'LIKE') ||
        this.isKeyword(this.peek(1), 'ILIKE'))
    ) {
      this.consume();
      negated = true;
    }

    if (this.matchKeyword('BETWEEN')) {
      const low = this.parseAdditive();
      this.expectKeyword('AND');
      const high = this.parseAdditive();
      return { kind: 'between', expr: left, low, high, negated };
    }

    if (this.matchKeyword('IN')) {
      this.expectPunct('(');
      const items: ExprAst[] = [];
      if (!this.matchPunct(')')) {
        do {
          items.push(this.parseExpr());
        } while (this.matchPunct(','));
        this.expectPunct(')');
      }
      return { kind: 'in', expr: left, items, negated };
    }

    if (this.matchKeyword('LIKE')) {
      const right = this.parseAdditive();
      const cmp: ExprAst = { kind: 'binary', op: 'LIKE', left, right };
      return negated ? { kind: 'unary', op: 'NOT', operand: cmp } : cmp;
    }

    if (this.matchKeyword('ILIKE')) {
      const right = this.parseAdditive();
      const cmp: ExprAst = { kind: 'binary', op: 'ILIKE', left, right };
      return negated ? { kind: 'unary', op: 'NOT', operand: cmp } : cmp;
    }

    const tok = this.peek();
    if (
      tok.kind === 'OPERATOR' &&
      (tok.value === '=' ||
        tok.value === '!=' ||
        tok.value === '<>' ||
        tok.value === '<' ||
        tok.value === '<=' ||
        tok.value === '>' ||
        tok.value === '>=')
    ) {
      this.consume();
      const op = tok.value === '<>' ? '!=' : (tok.value as '=' | '!=' | '<' | '<=' | '>' | '>=');
      const right = this.parseAdditive();
      return { kind: 'binary', op, left, right };
    }

    return left;
  }

  private parseAdditive(): ExprAst {
    let left = this.parseMultiplicative();
    while (
      this.peek().kind === 'OPERATOR' &&
      (this.peek().value === '+' ||
        this.peek().value === '-' ||
        this.peek().value === '<->')
    ) {
      const op = this.consume().value as '+' | '-' | '<->';
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): ExprAst {
    let left = this.parseUnary();
    while (
      this.peek().kind === 'OPERATOR' &&
      (this.peek().value === '*' || this.peek().value === '/')
    ) {
      const op = this.consume().value as '*' | '/';
      const right = this.parseUnary();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(): ExprAst {
    if (this.matchOperator('-')) {
      const operand = this.parseUnary();
      if (operand.kind === 'literal' && typeof operand.value === 'number') {
        return { kind: 'literal', value: -operand.value };
      }
      return { kind: 'unary', op: '-', operand };
    }
    if (this.matchOperator('+')) {
      return this.parseUnary();
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprAst {
    const tok = this.peek();

    if (this.matchPunct('(')) {
      const inner = this.parseExpr();
      this.expectPunct(')');
      return inner;
    }

    if (this.matchPunct('[')) {
      const elements: ExprAst[] = [];
      if (!this.matchPunct(']')) {
        do {
          elements.push(this.parseExpr());
        } while (this.matchPunct(','));
        this.expectPunct(']');
      }
      return { kind: 'vectorLiteral', elements };
    }

    if (tok.kind === 'NUMBER') {
      this.consume();
      return { kind: 'literal', value: Number(tok.value) };
    }

    if (tok.kind === 'STRING') {
      this.consume();
      return { kind: 'literal', value: tok.value };
    }

    if (this.matchKeyword('TRUE')) {
      return { kind: 'literal', value: true };
    }
    if (this.matchKeyword('FALSE')) {
      return { kind: 'literal', value: false };
    }
    if (this.matchKeyword('NULL')) {
      return { kind: 'literal', value: null };
    }

    if (tok.kind === 'IDENT') {
      // Aggregate function call: COUNT(*), COUNT(col), SUM(col), AVG(col), MIN(col), MAX(col)
      if (
        AGG_NAMES.has(tok.upper) &&
        this.peek(1).kind === 'PUNCT' &&
        this.peek(1).value === '('
      ) {
        const func = this.consume().upper as 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
        this.expectPunct('(');
        let distinct = false;
        let arg: ExprAst | '*';
        if (func === 'COUNT' && this.matchOperator('*')) {
          arg = '*';
        } else {
          distinct = this.matchKeyword('DISTINCT');
          arg = this.parseExpr();
        }
        this.expectPunct(')');
        return { kind: 'aggregate', func, arg, distinct };
      }

      this.consume();
      if (this.matchPunct('.')) {
        const colName = this.expectIdent(true);
        return { kind: 'column', table: tok.value, name: colName };
      }
      return { kind: 'column', name: tok.value };
    }

    throw new Error(`Unexpected token '${tok.value || 'EOF'}' in expression at pos ${tok.pos}`);
  }
}

function formatExprLabel(expr: ExprAst, _startPos: number, _endPos: number): string {
  switch (expr.kind) {
    case 'column':
      return expr.name;
    case 'aggregate':
      return expr.func.toLowerCase();
    case 'binary':
      if (expr.op === '<->') return 'distance';
      return 'expr';
    default:
      return 'expr';
  }
}

// ============================================================================
// 3. Internal Engine Types & Expression Evaluator
// ============================================================================

interface InternalTableEntry {
  schema: TableSchema;
  colMap: Map<string, ColumnDef>;
}

interface InternalIndexEntry {
  def: IndexDef;
  btree?: BTreeIndex;
  hnsw?: HnswVectorIndex;
}

interface EvalRow {
  /** Keyed by lowercase relation alias (or lowercase table name). */
  relations: Record<string, Record<string, SqlValue>>;
  /** Ordered list of relation aliases present in this row. */
  relationOrder: string[];
  /** Physical CTID when row comes directly from a base heap relation. */
  ctid?: TupleId;
  /** Underlying tuple record when from base heap scan. */
  tuple?: TupleRecord;
  /** Cached pre-computed vector distances if scanned via HNSW. */
  precomputedDistance?: number;
}

interface EvalContext {
  catalog: Map<string, InternalTableEntry>;
  indexes: Map<string, InternalIndexEntry>;
  aliasToTable: Map<string, string>;
  aliasToMetric: Map<string, Map<string, VectorDistanceMetric>>;
}

function getColumnMetric(
  ctx: EvalContext,
  tableAlias: string | undefined,
  colName: string
): VectorDistanceMetric {
  const lowerCol = colName.toLowerCase();
  if (tableAlias) {
    const m = ctx.aliasToMetric.get(tableAlias.toLowerCase())?.get(lowerCol);
    if (m) return m;
  }
  for (const map of ctx.aliasToMetric.values()) {
    const m = map.get(lowerCol);
    if (m) return m;
  }
  return 'cosine';
}

function resolveColumnValue(
  row: EvalRow,
  table: string | undefined,
  colName: string
): SqlValue {
  const lowerCol = colName.toLowerCase();
  if (table) {
    const rel = row.relations[table.toLowerCase()];
    if (!rel) {
      throw new Error(`Unknown table or alias '${table}'`);
    }
    if (Object.prototype.hasOwnProperty.call(rel, lowerCol)) {
      return rel[lowerCol];
    }
    // Check case-insensitive keys
    for (const [k, v] of Object.entries(rel)) {
      if (k.toLowerCase() === lowerCol) return v;
    }
    throw new Error(`Column '${table}.${colName}' does not exist`);
  }

  let foundVal: SqlValue | undefined;
  let matches = 0;
  for (const relKey of row.relationOrder) {
    const rel = row.relations[relKey];
    if (!rel) continue;
    for (const [k, v] of Object.entries(rel)) {
      if (k.toLowerCase() === lowerCol) {
        foundVal = v;
        matches++;
        break;
      }
    }
  }
  if (matches === 0) {
    throw new Error(`Column '${colName}' does not exist`);
  }
  return foundVal ?? null;
}

function matchLike(text: string, pattern: string, caseInsensitive: boolean): boolean {
  const s = caseInsensitive ? text.toLowerCase() : text;
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  // Linear-time wildcard matching immune to ReDoS backtracking.
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '_' || p[pi] === s[si])) {
      si++;
      pi++;
    } else if (pi < p.length && p[pi] === '%') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '%') {
    pi++;
  }
  return pi === p.length;
}

function compareScalars(a: SqlValue, b: SqlValue): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  const sa = Array.isArray(a) ? JSON.stringify(a) : String(a);
  const sb = Array.isArray(b) ? JSON.stringify(b) : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function evalVectorDistanceValues(
  leftVal: SqlValue,
  rightVal: SqlValue,
  metric: VectorDistanceMetric
): number {
  let vecA: number[] | null = Array.isArray(leftVal) ? leftVal : null;
  let vecB: number[] | null = Array.isArray(rightVal) ? rightVal : null;

  if (vecA && typeof rightVal === 'string') {
    vecB = Array.from(generateDeterministicEmbedding(rightVal, vecA.length));
  } else if (vecB && typeof leftVal === 'string') {
    vecA = Array.from(generateDeterministicEmbedding(leftVal, vecB.length));
  } else if (typeof leftVal === 'string' && typeof rightVal === 'string') {
    vecA = Array.from(generateDeterministicEmbedding(leftVal, DEFAULT_VECTOR_DIM));
    vecB = Array.from(generateDeterministicEmbedding(rightVal, DEFAULT_VECTOR_DIM));
  }

  if (!vecA || !vecB) {
    throw new Error('Vector distance operator <-> requires vector/string operands');
  }
  if (vecA.length !== vecB.length) {
    throw new Error(`Vector dimension mismatch: ${vecA.length} vs ${vecB.length}`);
  }

  switch (metric) {
    case 'l2':
      return l2Distance(vecA, vecB);
    case 'dot':
      return -dotProduct(vecA, vecB);
    case 'cosine':
    default:
      return cosineDistance(vecA, vecB);
  }
}

function aggSignature(agg: Extract<ExprAst, { kind: 'aggregate' }>): string {
  return `${agg.func}:${agg.distinct ? 'D' : 'A'}:${agg.arg === '*' ? '*' : JSON.stringify(agg.arg)}`;
}

function evalExpression(
  expr: ExprAst,
  row: EvalRow | null,
  ctx: EvalContext,
  aggLookup?: Map<string, SqlValue>
): SqlValue {
  if (expr.kind === 'aggregate') {
    const sig = aggSignature(expr);
    if (aggLookup && aggLookup.has(sig)) {
      return aggLookup.get(sig)!;
    }
    throw new Error(`Aggregate ${expr.func}(...) cannot be evaluated outside aggregation`);
  }

  switch (expr.kind) {
    case 'literal':
      return expr.value;

    case 'vectorLiteral': {
      const arr: number[] = [];
      for (const el of expr.elements) {
        const v = evalExpression(el, row, ctx, aggLookup);
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error('Vector literal elements must evaluate to finite numbers');
        }
        arr.push(v);
      }
      return arr;
    }

    case 'column': {
      if (!row) {
        throw new Error(`Cannot reference column '${expr.name}' without row context`);
      }
      return resolveColumnValue(row, expr.table, expr.name);
    }

    case 'unary': {
      if (expr.op === 'NOT') {
        const v = evalBoolValue(expr.operand, row, ctx, aggLookup);
        return v === null ? null : !v;
      }
      const val = evalExpression(expr.operand, row, ctx, aggLookup);
      if (val === null) return null;
      if (typeof val !== 'number') {
        throw new Error(`Unary '${expr.op}' requires numeric operand`);
      }
      return expr.op === '-' ? -val : val;
    }

    case 'isNull': {
      const v = evalExpression(expr.expr, row, ctx, aggLookup);
      return expr.negated ? v !== null : v === null;
    }

    case 'between': {
      const target = evalExpression(expr.expr, row, ctx, aggLookup);
      const low = evalExpression(expr.low, row, ctx, aggLookup);
      const high = evalExpression(expr.high, row, ctx, aggLookup);
      const geLow =
        target === null || low === null ? null : compareScalars(target, low) >= 0;
      const leHigh =
        target === null || high === null ? null : compareScalars(target, high) <= 0;
      let andRes: boolean | null;
      if (geLow === false || leHigh === false) {
        andRes = false;
      } else if (geLow === true && leHigh === true) {
        andRes = true;
      } else {
        andRes = null;
      }
      return expr.negated ? (andRes === null ? null : !andRes) : andRes;
    }

    case 'in': {
      const target = evalExpression(expr.expr, row, ctx, aggLookup);
      if (target === null) return null;
      let hasNull = false;
      for (const item of expr.items) {
        const itemVal = evalExpression(item, row, ctx, aggLookup);
        if (itemVal === null) {
          hasNull = true;
          continue;
        }
        if (compareScalars(target, itemVal) === 0) {
          return expr.negated ? false : true;
        }
      }
      if (hasNull) return null;
      return expr.negated ? true : false;
    }

    case 'binary': {
      if (expr.op === 'AND') {
        const l = evalBoolValue(expr.left, row, ctx, aggLookup);
        if (l === false) return false;
        const r = evalBoolValue(expr.right, row, ctx, aggLookup);
        if (r === false) return false;
        if (l === true && r === true) return true;
        return null;
      }
      if (expr.op === 'OR') {
        const l = evalBoolValue(expr.left, row, ctx, aggLookup);
        if (l === true) return true;
        const r = evalBoolValue(expr.right, row, ctx, aggLookup);
        if (r === true) return true;
        if (l === false && r === false) return false;
        return null;
      }

      const lv = evalExpression(expr.left, row, ctx, aggLookup);
      const rv = evalExpression(expr.right, row, ctx, aggLookup);

      if (expr.op === '<->') {
        if (lv === null || rv === null) return null;
        let metric: VectorDistanceMetric = 'cosine';
        if (expr.left.kind === 'column') {
          metric = getColumnMetric(ctx, expr.left.table, expr.left.name);
        } else if (expr.right.kind === 'column') {
          metric = getColumnMetric(ctx, expr.right.table, expr.right.name);
        }
        return evalVectorDistanceValues(lv, rv, metric);
      }

      if (lv === null || rv === null) {
        return null;
      }

      switch (expr.op) {
        case '+':
          if (typeof lv === 'number' && typeof rv === 'number') return lv + rv;
          throw new Error(`Operator '+' requires numbers`);
        case '-':
          if (typeof lv === 'number' && typeof rv === 'number') return lv - rv;
          throw new Error(`Operator '-' requires numbers`);
        case '*':
          if (typeof lv === 'number' && typeof rv === 'number') return lv * rv;
          throw new Error(`Operator '*' requires numbers`);
        case '/':
          if (typeof lv === 'number' && typeof rv === 'number') {
            if (rv === 0) throw new Error('Division by zero');
            return lv / rv;
          }
          throw new Error(`Operator '/' requires numbers`);
        case '=':
          return compareScalars(lv, rv) === 0;
        case '!=':
          return compareScalars(lv, rv) !== 0;
        case '<':
          return compareScalars(lv, rv) < 0;
        case '<=':
          return compareScalars(lv, rv) <= 0;
        case '>':
          return compareScalars(lv, rv) > 0;
        case '>=':
          return compareScalars(lv, rv) >= 0;
        case 'LIKE':
          return matchLike(String(lv), String(rv), false);
        case 'ILIKE':
          return matchLike(String(lv), String(rv), true);
      }
    }
  }
}

function evalBoolValue(
  expr: ExprAst,
  row: EvalRow | null,
  ctx: EvalContext,
  aggLookup?: Map<string, SqlValue>
): boolean | null {
  const val = evalExpression(expr, row, ctx, aggLookup);
  if (val === null) return null;
  return Boolean(val);
}

function evalPredicateTrue(
  expr: ExprAst,
  row: EvalRow,
  ctx: EvalContext,
  aggLookup?: Map<string, SqlValue>
): boolean {
  return evalBoolValue(expr, row, ctx, aggLookup) === true;
}

function exprContainsAggregate(expr: ExprAst): boolean {
  switch (expr.kind) {
    case 'aggregate':
      return true;
    case 'unary':
      return exprContainsAggregate(expr.operand);
    case 'binary':
      return exprContainsAggregate(expr.left) || exprContainsAggregate(expr.right);
    case 'between':
      return (
        exprContainsAggregate(expr.expr) ||
        exprContainsAggregate(expr.low) ||
        exprContainsAggregate(expr.high)
      );
    case 'isNull':
      return exprContainsAggregate(expr.expr);
    case 'in':
      return (
        exprContainsAggregate(expr.expr) ||
        expr.items.some((it) => exprContainsAggregate(it))
      );
    case 'vectorLiteral':
      return expr.elements.some((el) => exprContainsAggregate(el));
    default:
      return false;
  }
}

function collectAggregates(expr: ExprAst, out: Array<Extract<ExprAst, { kind: 'aggregate' }>>): void {
  switch (expr.kind) {
    case 'aggregate':
      out.push(expr);
      return;
    case 'unary':
      collectAggregates(expr.operand, out);
      return;
    case 'binary':
      collectAggregates(expr.left, out);
      collectAggregates(expr.right, out);
      return;
    case 'between':
      collectAggregates(expr.expr, out);
      collectAggregates(expr.low, out);
      collectAggregates(expr.high, out);
      return;
    case 'isNull':
      collectAggregates(expr.expr, out);
      return;
    case 'in':
      collectAggregates(expr.expr, out);
      expr.items.forEach((it) => collectAggregates(it, out));
      return;
    case 'vectorLiteral':
      expr.elements.forEach((el) => collectAggregates(el, out));
      return;
    default:
      return;
  }
}

function collectReferencedAliases(expr: ExprAst, out: Set<string>): void {
  switch (expr.kind) {
    case 'column':
      out.add(expr.table ? expr.table.toLowerCase() : '*');
      return;
    case 'unary':
      collectReferencedAliases(expr.operand, out);
      return;
    case 'binary':
      collectReferencedAliases(expr.left, out);
      collectReferencedAliases(expr.right, out);
      return;
    case 'between':
      collectReferencedAliases(expr.expr, out);
      collectReferencedAliases(expr.low, out);
      collectReferencedAliases(expr.high, out);
      return;
    case 'isNull':
      collectReferencedAliases(expr.expr, out);
      return;
    case 'in':
      collectReferencedAliases(expr.expr, out);
      expr.items.forEach((it) => collectReferencedAliases(it, out));
      return;
    case 'aggregate':
      if (expr.arg !== '*') collectReferencedAliases(expr.arg, out);
      return;
    case 'vectorLiteral':
      expr.elements.forEach((el) => collectReferencedAliases(el, out));
      return;
    default:
      return;
  }
}

function isConstantExpr(expr: ExprAst): boolean {
  switch (expr.kind) {
    case 'literal':
      return true;
    case 'vectorLiteral':
      return expr.elements.every(isConstantExpr);
    case 'unary':
      return isConstantExpr(expr.operand);
    case 'binary':
      return isConstantExpr(expr.left) && isConstantExpr(expr.right);
    case 'column':
    case 'aggregate':
      return false;
    case 'between':
      return isConstantExpr(expr.expr) && isConstantExpr(expr.low) && isConstantExpr(expr.high);
    case 'isNull':
      return isConstantExpr(expr.expr);
    case 'in':
      return isConstantExpr(expr.expr) && expr.items.every(isConstantExpr);
  }
}

function splitAndConjuncts(expr: ExprAst): ExprAst[] {
  if (expr.kind === 'binary' && expr.op === 'AND') {
    return [...splitAndConjuncts(expr.left), ...splitAndConjuncts(expr.right)];
  }
  return [expr];
}

function combineAndConjuncts(conjuncts: ExprAst[]): ExprAst | undefined {
  if (conjuncts.length === 0) return undefined;
  return conjuncts.reduce((acc, cur) => ({
    kind: 'binary',
    op: 'AND',
    left: acc,
    right: cur,
  }));
}

function exprBelongsToAlias(
  expr: ExprAst,
  targetAlias: string,
  tableCols: Set<string>
): boolean {
  switch (expr.kind) {
    case 'column':
      if (expr.table) return expr.table.toLowerCase() === targetAlias.toLowerCase();
      return tableCols.has(expr.name.toLowerCase());
    case 'literal':
      return true;
    case 'vectorLiteral':
      return expr.elements.every((el) => exprBelongsToAlias(el, targetAlias, tableCols));
    case 'unary':
      return exprBelongsToAlias(expr.operand, targetAlias, tableCols);
    case 'binary':
      return (
        exprBelongsToAlias(expr.left, targetAlias, tableCols) &&
        exprBelongsToAlias(expr.right, targetAlias, tableCols)
      );
    case 'between':
      return (
        exprBelongsToAlias(expr.expr, targetAlias, tableCols) &&
        exprBelongsToAlias(expr.low, targetAlias, tableCols) &&
        exprBelongsToAlias(expr.high, targetAlias, tableCols)
      );
    case 'isNull':
      return exprBelongsToAlias(expr.expr, targetAlias, tableCols);
    case 'in':
      return (
        exprBelongsToAlias(expr.expr, targetAlias, tableCols) &&
        expr.items.every((it) => exprBelongsToAlias(it, targetAlias, tableCols))
      );
    case 'aggregate':
      return false;
  }
}

// ============================================================================
// 4. Volcano Iterator Operators
// ============================================================================

interface VolcanoOperator {
  open(): void;
  next(): EvalRow | null;
  close(): void;
  getExplainNode(): ExplainNode;
}

function makeBaseEvalRow(
  alias: string,
  tuple: TupleRecord,
  precomputedDistance?: number
): EvalRow {
  const lowerRel: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(tuple.data)) {
    lowerRel[k.toLowerCase()] = v;
  }
  const lowerAlias = alias.toLowerCase();
  return {
    relations: { [lowerAlias]: lowerRel },
    relationOrder: [lowerAlias],
    ctid: { pageId: tuple.ctid.pageId, slotIndex: tuple.ctid.slotIndex },
    tuple,
    precomputedDistance,
  };
}

class SeqScanOperator implements VolcanoOperator {
  private pageCursor = 0;
  private pageTuples: TupleRecord[] = [];
  private tupleCursor = 0;

  private actualRows = 0;
  private rowsScanned = 0;
  private pagesTouchedSet = new Set<number>();
  private timeUs = 0;

  constructor(
    private readonly table: InternalTableEntry,
    private readonly alias: string,
    private readonly bufferPool: BufferPoolManager,
    private readonly txManager: TransactionAndRecoveryManager,
    private readonly snapshot: Snapshot,
    private readonly estimatedCost: number
  ) {}

  open(): void {
    this.pageCursor = 0;
    this.pageTuples = [];
    this.tupleCursor = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;
    this.pagesTouchedSet.clear();
    this.timeUs = 0;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      while (true) {
        if (this.tupleCursor < this.pageTuples.length) {
          const tuple = this.pageTuples[this.tupleCursor++];
          this.rowsScanned++;
          if (this.txManager.isTupleVisible(tuple, this.snapshot)) {
            this.actualRows++;
            return makeBaseEvalRow(this.alias, tuple);
          }
          continue;
        }

        if (this.pageCursor >= this.table.schema.pageIds.length) {
          return null;
        }

        const pageId = this.table.schema.pageIds[this.pageCursor++];
        const page = this.bufferPool.fetchPage(pageId, this.table.schema.name);
        try {
          this.pagesTouchedSet.add(pageId);
          this.pageTuples = page.getAllTuples(true);
          this.tupleCursor = 0;
        } finally {
          this.bufferPool.unpinPage(pageId, false);
        }
      }
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.pageTuples = [];
  }

  getExplainNode(): ExplainNode {
    return {
      operator: 'SeqScan',
      relation: this.table.schema.name,
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: this.pagesTouchedSet.size,
      executionTimeUs: Math.round(this.timeUs),
      detail: `Sequential heap scan across ${this.table.schema.pageIds.length} slotted page(s)`,
      children: [],
    };
  }
}

class IndexScanOperator implements VolcanoOperator {
  private matchedRows: EvalRow[] = [];
  private cursor = 0;
  private actualRows = 0;
  private rowsScanned = 0;
  private pagesTouchedSet = new Set<number>();
  private timeUs = 0;
  public trace: BTreeTraversalTrace | null = null;

  constructor(
    private readonly mode: 'IndexSeek' | 'IndexRangeScan',
    private readonly table: InternalTableEntry,
    private readonly alias: string,
    private readonly indexEntry: InternalIndexEntry,
    private readonly seekKey: BTreeKey | null,
    private readonly rangeSpec: {
      minKey: BTreeKey;
      maxKey: BTreeKey;
      inclusiveMin: boolean;
      inclusiveMax: boolean;
    } | null,
    private readonly bufferPool: BufferPoolManager,
    private readonly txManager: TransactionAndRecoveryManager,
    private readonly snapshot: Snapshot,
    private readonly estimatedCost: number,
    private readonly detail: string
  ) {}

  open(): void {
    const start = performance.now();
    this.matchedRows = [];
    this.cursor = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;
    this.pagesTouchedSet.clear();

    const btree = this.indexEntry.btree;
    if (!btree) {
      this.timeUs = Math.round((performance.now() - start) * 1000);
      return;
    }

    const ctids: TupleId[] = [];
    if (this.mode === 'IndexSeek' && this.seekKey !== null) {
      const res = btree.searchKey(this.seekKey);
      this.trace = res.trace;
      ctids.push(...res.ctids);
    } else if (this.mode === 'IndexRangeScan' && this.rangeSpec) {
      const res = btree.rangeScan(
        this.rangeSpec.minKey,
        this.rangeSpec.maxKey,
        this.rangeSpec.inclusiveMin,
        this.rangeSpec.inclusiveMax
      );
      this.trace = res.trace;
      for (const entry of res.entries) {
        ctids.push(...entry.ctids);
      }
    }

    const seenCtids = new Set<string>();
    const ctidsByPage = new Map<number, number[]>();
    for (const ctid of ctids) {
      const key = `${ctid.pageId}:${ctid.slotIndex}`;
      if (seenCtids.has(key)) continue;
      seenCtids.add(key);
      const list = ctidsByPage.get(ctid.pageId) ?? [];
      list.push(ctid.slotIndex);
      ctidsByPage.set(ctid.pageId, list);
    }

    for (const [pageId, slotIndices] of ctidsByPage.entries()) {
      const page = this.bufferPool.fetchPage(pageId, this.table.schema.name);
      try {
        this.pagesTouchedSet.add(pageId);
        for (const slotIdx of slotIndices) {
          const tuple = page.readTuple(slotIdx);
          if (!tuple) continue;
          this.rowsScanned++;
          if (this.txManager.isTupleVisible(tuple, this.snapshot)) {
            this.matchedRows.push(makeBaseEvalRow(this.alias, tuple));
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }

    this.timeUs = (performance.now() - start) * 1000;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      if (this.cursor >= this.matchedRows.length) return null;
      this.actualRows++;
      return this.matchedRows[this.cursor++];
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.matchedRows = [];
  }

  getExplainNode(): ExplainNode {
    return {
      operator: this.mode,
      relation: this.table.schema.name,
      indexName: this.indexEntry.def.name,
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: this.pagesTouchedSet.size,
      executionTimeUs: Math.round(this.timeUs),
      detail: this.detail,
      children: [],
    };
  }
}

class HnswVectorScanOperator implements VolcanoOperator {
  private matchedRows: EvalRow[] = [];
  private cursor = 0;
  private actualRows = 0;
  private rowsScanned = 0;
  private pagesTouchedSet = new Set<number>();
  private timeUs = 0;
  public trace: HnswSearchTrace | null = null;

  constructor(
    private readonly table: InternalTableEntry,
    private readonly alias: string,
    private readonly indexEntry: InternalIndexEntry,
    private readonly queryVector: Float32Array | number[],
    private readonly k: number,
    private readonly overFetch: boolean,
    private readonly bufferPool: BufferPoolManager,
    private readonly txManager: TransactionAndRecoveryManager,
    private readonly snapshot: Snapshot,
    private readonly estimatedCost: number,
    private readonly detail: string
  ) {}

  open(): void {
    const start = performance.now();
    this.matchedRows = [];
    this.cursor = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;
    this.pagesTouchedSet.clear();

    const hnsw = this.indexEntry.hnsw;
    if (!hnsw) {
      this.timeUs = Math.round((performance.now() - start) * 1000);
      return;
    }

    const snap = hnsw.getSnapshot();
    const effectiveK = this.overFetch
      ? Math.max(this.k, snap.totalNodes)
      : Math.min(snap.totalNodes, Math.max(this.k + 4, this.k));
    const efSearch = Math.max(24, effectiveK * 2);
    const searchTrace = hnsw.search(this.queryVector, effectiveK, efSearch);

    const visibleHits: typeof searchTrace.topResults = [];
    for (const hit of searchTrace.topResults) {
      if (!this.overFetch && visibleHits.length >= this.k) break;
      if (!hit.ctid) continue;
      const page = this.bufferPool.fetchPage(hit.ctid.pageId, this.table.schema.name);
      try {
        this.pagesTouchedSet.add(hit.ctid.pageId);
        const tuple = page.readTuple(hit.ctid.slotIndex);
        if (!tuple) continue;
        this.rowsScanned++;
        if (this.txManager.isTupleVisible(tuple, this.snapshot)) {
          this.matchedRows.push(makeBaseEvalRow(this.alias, tuple, hit.distance));
          visibleHits.push(hit);
        }
      } finally {
        this.bufferPool.unpinPage(hit.ctid.pageId, false);
      }
    }

    this.trace = {
      ...searchTrace,
      k: this.k,
      topResults: visibleHits.slice(0, this.k),
    };
    this.timeUs = (performance.now() - start) * 1000;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      if (this.cursor >= this.matchedRows.length) return null;
      this.actualRows++;
      return this.matchedRows[this.cursor++];
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.matchedRows = [];
  }

  getExplainNode(): ExplainNode {
    return {
      operator: 'HnswVectorScan',
      relation: this.table.schema.name,
      indexName: this.indexEntry.def.name,
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: this.pagesTouchedSet.size,
      executionTimeUs: Math.round(this.timeUs),
      detail: this.detail,
      children: [],
    };
  }
}

class FilterOperator implements VolcanoOperator {
  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly child: VolcanoOperator,
    private readonly predicate: ExprAst,
    private readonly ctx: EvalContext,
    private readonly estimatedCost: number,
    private readonly detail: string
  ) {}

  open(): void {
    this.actualRows = 0;
    this.rowsScanned = 0;
    this.timeUs = 0;
    this.child.open();
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      while (true) {
        const row = this.child.next();
        if (row === null) return null;
        this.rowsScanned++;
        if (evalPredicateTrue(this.predicate, row, this.ctx)) {
          this.actualRows++;
          return row;
        }
      }
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.child.close();
  }

  getExplainNode(): ExplainNode {
    const childPlan = this.child.getExplainNode();
    return {
      operator: 'Filter',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: childPlan.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail: this.detail,
      children: [childPlan],
    };
  }
}

function combineJoinRows(
  left: EvalRow,
  right: EvalRow | null,
  rightNullShape: Record<string, SqlValue>,
  rightAlias: string
): EvalRow {
  const relations: Record<string, Record<string, SqlValue>> = {
    ...left.relations,
  };
  const relationOrder = [...left.relationOrder];
  const lowerRight = rightAlias.toLowerCase();

  if (right) {
    for (const [k, v] of Object.entries(right.relations)) {
      relations[k] = v;
    }
    for (const ord of right.relationOrder) {
      if (!relationOrder.includes(ord)) {
        relationOrder.push(ord);
      }
    }
  } else {
    relations[lowerRight] = { ...rightNullShape };
    if (!relationOrder.includes(lowerRight)) {
      relationOrder.push(lowerRight);
    }
  }

  return { relations, relationOrder };
}

function makeHashKey(val: SqlValue): string | null {
  if (val === null) return null;
  if (typeof val === 'number') return `n:${val}`;
  if (typeof val === 'string') return `s:${val}`;
  if (typeof val === 'boolean') return `b:${val}`;
  return `v:${JSON.stringify(val)}`;
}

class HashJoinOperator implements VolcanoOperator {
  private hashTable = new Map<string, EvalRow[]>();
  private currentLeft: EvalRow | null = null;
  private currentMatches: EvalRow[] = [];
  private matchIdx = 0;

  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly leftChild: VolcanoOperator,
    private readonly rightChild: VolcanoOperator,
    private readonly joinType: 'INNER' | 'LEFT',
    private readonly leftKeyExpr: ExprAst,
    private readonly rightKeyExpr: ExprAst,
    private readonly fullOnExpr: ExprAst,
    private readonly rightAlias: string,
    private readonly rightNullShape: Record<string, SqlValue>,
    private readonly ctx: EvalContext,
    private readonly estimatedCost: number,
    private readonly detail: string
  ) {}

  open(): void {
    const start = performance.now();
    this.hashTable.clear();
    this.currentLeft = null;
    this.currentMatches = [];
    this.matchIdx = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;

    this.leftChild.open();
    this.rightChild.open();

    let rRow = this.rightChild.next();
    while (rRow !== null) {
      this.rowsScanned++;
      const keyVal = evalExpression(this.rightKeyExpr, rRow, this.ctx);
      const key = makeHashKey(keyVal);
      if (key !== null) {
        const bucket = this.hashTable.get(key) ?? [];
        bucket.push(rRow);
        this.hashTable.set(key, bucket);
      }
      rRow = this.rightChild.next();
    }
    this.timeUs = (performance.now() - start) * 1000;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      while (true) {
        while (this.currentLeft !== null && this.matchIdx < this.currentMatches.length) {
          const rightRow = this.currentMatches[this.matchIdx++];
          const combined = combineJoinRows(
            this.currentLeft,
            rightRow,
            this.rightNullShape,
            this.rightAlias
          );
          if (evalPredicateTrue(this.fullOnExpr, combined, this.ctx)) {
            this.actualRows++;
            return combined;
          }
        }

        const nextLeft = this.leftChild.next();
        if (nextLeft === null) {
          this.currentLeft = null;
          return null;
        }
        this.rowsScanned++;
        this.currentLeft = nextLeft;

        const keyVal = evalExpression(this.leftKeyExpr, nextLeft, this.ctx);
        const key = makeHashKey(keyVal);
        const candidates = key !== null ? this.hashTable.get(key) ?? [] : [];

        // Filter candidates with fullOnExpr eagerly to handle LEFT JOIN unmatched emission cleanly
        const validJoined: EvalRow[] = [];
        for (const cand of candidates) {
          const combined = combineJoinRows(
            nextLeft,
            cand,
            this.rightNullShape,
            this.rightAlias
          );
          if (evalPredicateTrue(this.fullOnExpr, combined, this.ctx)) {
            validJoined.push(cand);
          }
        }

        if (validJoined.length > 0) {
          this.currentMatches = validJoined;
          this.matchIdx = 0;
          continue;
        }

        if (this.joinType === 'LEFT') {
          this.currentMatches = [];
          this.matchIdx = 0;
          this.actualRows++;
          return combineJoinRows(nextLeft, null, this.rightNullShape, this.rightAlias);
        }
      }
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.hashTable.clear();
    this.leftChild.close();
    this.rightChild.close();
  }

  getExplainNode(): ExplainNode {
    const lp = this.leftChild.getExplainNode();
    const rp = this.rightChild.getExplainNode();
    return {
      operator: 'HashJoin',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: lp.pagesTouched + rp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail: this.detail,
      children: [lp, rp],
    };
  }
}

class NestedLoopJoinOperator implements VolcanoOperator {
  private rightRows: EvalRow[] = [];
  private currentLeft: EvalRow | null = null;
  private rightIdx = 0;
  private matchedCurrentLeft = false;

  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly leftChild: VolcanoOperator,
    private readonly rightChild: VolcanoOperator,
    private readonly joinType: 'INNER' | 'LEFT',
    private readonly onExpr: ExprAst,
    private readonly rightAlias: string,
    private readonly rightNullShape: Record<string, SqlValue>,
    private readonly ctx: EvalContext,
    private readonly estimatedCost: number,
    private readonly detail: string
  ) {}

  open(): void {
    const start = performance.now();
    this.rightRows = [];
    this.currentLeft = null;
    this.rightIdx = 0;
    this.matchedCurrentLeft = false;
    this.actualRows = 0;
    this.rowsScanned = 0;

    this.leftChild.open();
    this.rightChild.open();
    let r = this.rightChild.next();
    while (r !== null) {
      this.rightRows.push(r);
      r = this.rightChild.next();
    }
    this.timeUs = (performance.now() - start) * 1000;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      while (true) {
        if (this.currentLeft === null) {
          this.currentLeft = this.leftChild.next();
          if (this.currentLeft === null) return null;
          this.rightIdx = 0;
          this.matchedCurrentLeft = false;
        }

        if (this.rightIdx < this.rightRows.length) {
          const rightRow = this.rightRows[this.rightIdx++];
          this.rowsScanned++;
          const combined = combineJoinRows(
            this.currentLeft,
            rightRow,
            this.rightNullShape,
            this.rightAlias
          );
          if (evalPredicateTrue(this.onExpr, combined, this.ctx)) {
            this.matchedCurrentLeft = true;
            this.actualRows++;
            return combined;
          }
          continue;
        }

        if (!this.matchedCurrentLeft && this.joinType === 'LEFT') {
          const unmatched = combineJoinRows(
            this.currentLeft,
            null,
            this.rightNullShape,
            this.rightAlias
          );
          this.currentLeft = null;
          this.actualRows++;
          return unmatched;
        }

        this.currentLeft = null;
      }
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.rightRows = [];
    this.leftChild.close();
    this.rightChild.close();
  }

  getExplainNode(): ExplainNode {
    const lp = this.leftChild.getExplainNode();
    const rp = this.rightChild.getExplainNode();
    return {
      operator: 'NestedLoopJoin',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: lp.pagesTouched + rp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail: this.detail,
      children: [lp, rp],
    };
  }
}

interface AggregatedEvalRow extends EvalRow {
  aggValues: Map<string, SqlValue>;
}

class AggregateOperator implements VolcanoOperator {
  private outputRows: AggregatedEvalRow[] = [];
  private cursor = 0;
  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly child: VolcanoOperator,
    private readonly groupBy: ExprAst[],
    private readonly aggregates: Array<Extract<ExprAst, { kind: 'aggregate' }>>,
    private readonly having: ExprAst | undefined,
    private readonly ctx: EvalContext,
    private readonly estimatedCost: number
  ) {}

  open(): void {
    const start = performance.now();
    this.outputRows = [];
    this.cursor = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;

    this.child.open();

    const groups = new Map<string, EvalRow[]>();
    let row = this.child.next();
    while (row !== null) {
      this.rowsScanned++;
      const keyVals = this.groupBy.map((g) => evalExpression(g, row, this.ctx));
      const groupKey = JSON.stringify(keyVals);
      const bucket = groups.get(groupKey);
      if (bucket) {
        bucket.push(row);
      } else {
        groups.set(groupKey, [row]);
      }
      row = this.child.next();
    }

    // Global aggregate (no GROUP BY) yields 1 row even on empty input
    if (groups.size === 0 && this.groupBy.length === 0) {
      groups.set('[]', []);
    }

    for (const bucket of groups.values()) {
      const sampleRow: EvalRow =
        bucket[0] ?? { relations: {}, relationOrder: [] };
      const aggMap = new Map<string, SqlValue>();

      for (const agg of this.aggregates) {
        const sig = aggSignature(agg);
        if (!aggMap.has(sig)) {
          aggMap.set(sig, this.computeAggregate(agg, bucket));
        }
      }

      const aggRow: AggregatedEvalRow = {
        relations: sampleRow.relations,
        relationOrder: sampleRow.relationOrder,
        aggValues: aggMap,
      };

      if (
        !this.having ||
        evalPredicateTrue(this.having, aggRow, this.ctx, aggMap)
      ) {
        this.outputRows.push(aggRow);
      }
    }

    this.timeUs = (performance.now() - start) * 1000;
  }

  private computeAggregate(
    agg: Extract<ExprAst, { kind: 'aggregate' }>,
    bucket: EvalRow[]
  ): SqlValue {
    if (agg.func === 'COUNT' && agg.arg === '*') {
      return bucket.length;
    }

    const vals: SqlValue[] = [];
    const seen = new Set<string>();
    for (const r of bucket) {
      const v = evalExpression(agg.arg as ExprAst, r, this.ctx);
      if (v === null) continue;
      if (agg.distinct) {
        const k = JSON.stringify(v);
        if (seen.has(k)) continue;
        seen.add(k);
      }
      vals.push(v);
    }

    if (agg.func === 'COUNT') {
      return vals.length;
    }

    if (vals.length === 0) {
      return null;
    }

    if (agg.func === 'SUM') {
      let sum = 0;
      for (const v of vals) {
        if (typeof v !== 'number') {
          throw new Error('SUM() requires numeric values');
        }
        sum += v;
      }
      return sum;
    }

    if (agg.func === 'AVG') {
      let sum = 0;
      for (const v of vals) {
        if (typeof v !== 'number') {
          throw new Error('AVG() requires numeric values');
        }
        sum += v;
      }
      return sum / vals.length;
    }

    if (agg.func === 'MIN') {
      let best = vals[0];
      for (let i = 1; i < vals.length; i++) {
        if (compareScalars(vals[i], best) < 0) best = vals[i];
      }
      return best;
    }

    // MAX
    let best = vals[0];
    for (let i = 1; i < vals.length; i++) {
      if (compareScalars(vals[i], best) > 0) best = vals[i];
    }
    return best;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      if (this.cursor >= this.outputRows.length) return null;
      this.actualRows++;
      return this.outputRows[this.cursor++];
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.outputRows = [];
    this.child.close();
  }

  getExplainNode(): ExplainNode {
    const cp = this.child.getExplainNode();
    return {
      operator: 'Aggregate',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: cp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail:
        this.groupBy.length > 0
          ? `HashAggregate (${this.groupBy.length} GROUP BY key(s))`
          : 'ScalarAggregate',
      children: [cp],
    };
  }
}

function getAggLookup(row: EvalRow): Map<string, SqlValue> | undefined {
  return 'aggValues' in row ? (row as AggregatedEvalRow).aggValues : undefined;
}

class SortOperator implements VolcanoOperator {
  private sortedRows: EvalRow[] = [];
  private cursor = 0;
  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly child: VolcanoOperator,
    private readonly orderBy: OrderByItemAst[],
    private readonly aliasExprMap: Map<string, ExprAst>,
    private readonly ctx: EvalContext,
    private readonly estimatedCost: number
  ) {}

  open(): void {
    const start = performance.now();
    this.sortedRows = [];
    this.cursor = 0;
    this.actualRows = 0;
    this.rowsScanned = 0;

    this.child.open();
    const collected: Array<{ row: EvalRow; keys: SqlValue[] }> = [];
    let row = this.child.next();
    while (row !== null) {
      this.rowsScanned++;
      const aggMap = getAggLookup(row);
      const keys = this.orderBy.map((item) => {
        if (item.expr.kind === 'column' && !item.expr.table) {
          const aliased = this.aliasExprMap.get(item.expr.name.toLowerCase());
          if (aliased) {
            return evalExpression(aliased, row, this.ctx, aggMap);
          }
        }
        return evalExpression(item.expr, row, this.ctx, aggMap);
      });
      collected.push({ row, keys });
      row = this.child.next();
    }

    collected.sort((a, b) => {
      for (let i = 0; i < this.orderBy.length; i++) {
        const cmp = compareScalars(a.keys[i], b.keys[i]);
        if (cmp !== 0) {
          return this.orderBy[i].direction === 'DESC' ? -cmp : cmp;
        }
      }
      return 0;
    });

    this.sortedRows = collected.map((c) => c.row);
    this.timeUs = (performance.now() - start) * 1000;
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      if (this.cursor >= this.sortedRows.length) return null;
      this.actualRows++;
      return this.sortedRows[this.cursor++];
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.sortedRows = [];
    this.child.close();
  }

  getExplainNode(): ExplainNode {
    const cp = this.child.getExplainNode();
    return {
      operator: 'Sort',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: cp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail: `Sort by ${this.orderBy.length} key(s)`,
      children: [cp],
    };
  }
}

class LimitOperator implements VolcanoOperator {
  private emitted = 0;
  private skipped = 0;
  private rowsScanned = 0;
  private timeUs = 0;

  constructor(
    private readonly child: VolcanoOperator,
    private readonly limit: number,
    private readonly offset: number,
    private readonly estimatedCost: number
  ) {}

  open(): void {
    this.emitted = 0;
    this.skipped = 0;
    this.rowsScanned = 0;
    this.timeUs = 0;
    this.child.open();
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      if (this.emitted >= this.limit) return null;

      while (this.skipped < this.offset) {
        const r = this.child.next();
        if (r === null) return null;
        this.rowsScanned++;
        this.skipped++;
      }

      const row = this.child.next();
      if (row === null) return null;
      this.rowsScanned++;
      this.emitted++;
      return row;
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.child.close();
  }

  getExplainNode(): ExplainNode {
    const cp = this.child.getExplainNode();
    return {
      operator: 'Limit',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.emitted,
      rowsScanned: this.rowsScanned,
      pagesTouched: cp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail:
        this.offset > 0
          ? `LIMIT ${this.limit} OFFSET ${this.offset}`
          : `LIMIT ${this.limit}`,
      children: [cp],
    };
  }
}

interface ProjectedColumnSpec {
  outputName: string;
  evaluate: (row: EvalRow) => SqlValue;
}

class ProjectionOperator implements VolcanoOperator {
  private actualRows = 0;
  private rowsScanned = 0;
  private timeUs = 0;
  private seenDistinct = new Set<string>();

  constructor(
    private readonly child: VolcanoOperator,
    public readonly outputColumns: string[],
    private readonly specs: ProjectedColumnSpec[],
    private readonly distinct: boolean,
    private readonly estimatedCost: number
  ) {}

  open(): void {
    this.actualRows = 0;
    this.rowsScanned = 0;
    this.timeUs = 0;
    this.seenDistinct.clear();
    this.child.open();
  }

  next(): EvalRow | null {
    const start = performance.now();
    try {
      while (true) {
        const row = this.child.next();
        if (row === null) return null;
        this.rowsScanned++;

        const outObj: Record<string, SqlValue> = {};
        for (const spec of this.specs) {
          outObj[spec.outputName] = spec.evaluate(row);
        }

        if (this.distinct) {
          const sig = JSON.stringify(this.outputColumns.map((c) => outObj[c]));
          if (this.seenDistinct.has(sig)) continue;
          this.seenDistinct.add(sig);
        }

        this.actualRows++;
        return {
          relations: { __out: outObj },
          relationOrder: ['__out'],
          ctid: row.ctid,
          tuple: row.tuple,
        };
      }
    } finally {
      this.timeUs += (performance.now() - start) * 1000;
    }
  }

  close(): void {
    this.seenDistinct.clear();
    this.child.close();
  }

  getExplainNode(): ExplainNode {
    const cp = this.child.getExplainNode();
    return {
      operator: 'Projection',
      estimatedCost: Number(this.estimatedCost.toFixed(2)),
      actualRows: this.actualRows,
      rowsScanned: this.rowsScanned,
      pagesTouched: cp.pagesTouched,
      executionTimeUs: Math.round(this.timeUs),
      detail: `Columns: ${this.outputColumns.join(', ')}`,
      children: [cp],
    };
  }
}

// ============================================================================
// 5. Cost-Based Optimizer (CBO)
// ============================================================================

interface PlanBuildResult {
  root: VolcanoOperator;
  columns: string[];
  collectTraces: () => {
    btreeTrace?: BTreeTraversalTrace;
    hnswTrace?: HnswSearchTrace;
  };
}

class CostBasedOptimizer {
  constructor(
    private readonly catalog: Map<string, InternalTableEntry>,
    private readonly indexes: Map<string, InternalIndexEntry>,
    private readonly bufferPool: BufferPoolManager,
    private readonly txManager: TransactionAndRecoveryManager
  ) {}

  private findBTreeIndex(tableName: string, colName: string): InternalIndexEntry | undefined {
    const tLower = tableName.toLowerCase();
    const cLower = colName.toLowerCase();
    for (const idx of this.indexes.values()) {
      if (
        idx.def.type === 'BTREE' &&
        idx.def.tableName.toLowerCase() === tLower &&
        idx.def.columnName.toLowerCase() === cLower
      ) {
        return idx;
      }
    }
    return undefined;
  }

  private findHnswIndex(tableName: string, colName: string): InternalIndexEntry | undefined {
    const tLower = tableName.toLowerCase();
    const cLower = colName.toLowerCase();
    for (const idx of this.indexes.values()) {
      if (
        idx.def.type === 'HNSW' &&
        idx.def.tableName.toLowerCase() === tLower &&
        idx.def.columnName.toLowerCase() === cLower
      ) {
        return idx;
      }
    }
    return undefined;
  }

  buildSelectPlan(stmt: SelectStmtAst, snapshot: Snapshot): PlanBuildResult {
    const baseTable = this.requireTable(stmt.fromTable);
    const baseAlias = (stmt.fromAlias ?? baseTable.schema.name).toLowerCase();

    const aliasToTable = new Map<string, string>();
    const aliasOrder: string[] = [baseAlias];
    aliasToTable.set(baseAlias, baseTable.schema.name);

    const joinedRelations: Array<{
      alias: string;
      table: InternalTableEntry;
      join: JoinClauseAst;
    }> = [];

    for (const j of stmt.joins) {
      const jt = this.requireTable(j.tableName);
      const ja = (j.alias ?? jt.schema.name).toLowerCase();
      if (aliasToTable.has(ja)) {
        throw new Error(`Duplicate table/alias '${ja}' in FROM/JOIN`);
      }
      aliasToTable.set(ja, jt.schema.name);
      aliasOrder.push(ja);
      joinedRelations.push({ alias: ja, table: jt, join: j });
    }

    const aliasToMetric = new Map<string, Map<string, VectorDistanceMetric>>();
    for (const [alias, tblName] of aliasToTable.entries()) {
      const metricMap = new Map<string, VectorDistanceMetric>();
      for (const idx of this.indexes.values()) {
        if (
          idx.def.type === 'HNSW' &&
          idx.def.tableName.toLowerCase() === tblName.toLowerCase()
        ) {
          metricMap.set(idx.def.columnName.toLowerCase(), idx.def.metric ?? 'cosine');
        }
      }
      aliasToMetric.set(alias, metricMap);
    }

    const ctx: EvalContext = {
      catalog: this.catalog,
      indexes: this.indexes,
      aliasToTable,
      aliasToMetric,
    };

    // Map SELECT aliases so ORDER BY alias works cleanly
    const aliasExprMap = new Map<string, ExprAst>();
    for (const item of stmt.items) {
      if (item.kind === 'expr' && item.alias) {
        aliasExprMap.set(item.alias.toLowerCase(), item.expr);
      }
    }

    const hasGroupOrAgg =
      stmt.groupBy.length > 0 ||
      stmt.having !== undefined ||
      stmt.items.some((it) => it.kind === 'expr' && exprContainsAggregate(it.expr)) ||
      stmt.orderBy.some((o) => exprContainsAggregate(o.expr));

    // Split WHERE conjuncts for predicate pushdown
    const allWhereConjuncts = stmt.where ? splitAndConjuncts(stmt.where) : [];
    const perAliasConjuncts = new Map<string, ExprAst[]>();
    for (const alias of aliasOrder) {
      perAliasConjuncts.set(alias, []);
    }
    const residualConjuncts: ExprAst[] = [];

    const baseColSet = new Set(baseTable.schema.columns.map((c) => c.name.toLowerCase()));
    const hasLeftJoin = stmt.joins.some((j) => j.joinType === 'LEFT');

    for (const conj of allWhereConjuncts) {
      const refs = new Set<string>();
      collectReferencedAliases(conj, refs);

      let pushed = false;
      if (!refs.has('*') && refs.size === 1) {
        const onlyAlias = Array.from(refs)[0];
        if (onlyAlias === baseAlias) {
          perAliasConjuncts.get(baseAlias)!.push(conj);
          pushed = true;
        } else if (!hasLeftJoin && perAliasConjuncts.has(onlyAlias)) {
          perAliasConjuncts.get(onlyAlias)!.push(conj);
          pushed = true;
        }
      } else if (refs.has('*') && stmt.joins.length === 0) {
        if (exprBelongsToAlias(conj, baseAlias, baseColSet)) {
          perAliasConjuncts.get(baseAlias)!.push(conj);
          pushed = true;
        }
      }

      if (!pushed) {
        residualConjuncts.push(conj);
      }
    }

    // Check if single-table HNSW Vector Scan applies
    let hnswScanOp: HnswVectorScanOperator | undefined;
    let hnswSatisfiedOrder = false;
    const indexScanOps: IndexScanOperator[] = [];

    const baseConjuncts = perAliasConjuncts.get(baseAlias) ?? [];

    let leftOp: VolcanoOperator;
    let leftPlanCost = 0;

    if (
      stmt.joins.length === 0 &&
      !hasGroupOrAgg &&
      stmt.orderBy.length === 1 &&
      stmt.orderBy[0].direction === 'ASC'
    ) {
      const hnswCandidate = this.tryBuildHnswScan(
        baseTable,
        baseAlias,
        stmt.orderBy[0],
        aliasExprMap,
        stmt.distinct ? undefined : stmt.limit,
        baseConjuncts.length > 0 || residualConjuncts.length > 0,
        snapshot,
        ctx
      );
      if (hnswCandidate) {
        hnswScanOp = hnswCandidate.op;
        leftOp = hnswCandidate.op;
        leftPlanCost = hnswCandidate.cost;
        hnswSatisfiedOrder = true;

        const baseFilterExpr = combineAndConjuncts(baseConjuncts);
        if (baseFilterExpr) {
          leftPlanCost += 1.5;
          leftOp = new FilterOperator(
            leftOp,
            baseFilterExpr,
            ctx,
            leftPlanCost,
            'Post-HNSW hybrid SQL filter'
          );
        }
      } else {
        const scan = this.planBaseRelationScan(
          baseTable,
          baseAlias,
          baseConjuncts,
          snapshot,
          ctx
        );
        leftOp = scan.op;
        leftPlanCost = scan.cost;
        if (scan.indexOp) indexScanOps.push(scan.indexOp);
      }
    } else {
      const scan = this.planBaseRelationScan(
        baseTable,
        baseAlias,
        baseConjuncts,
        snapshot,
        ctx
      );
      leftOp = scan.op;
      leftPlanCost = scan.cost;
      if (scan.indexOp) indexScanOps.push(scan.indexOp);
    }

    // Build Join pipeline
    for (const jr of joinedRelations) {
      const rightConjuncts = perAliasConjuncts.get(jr.alias) ?? [];
      const rightScan = this.planBaseRelationScan(
        jr.table,
        jr.alias,
        rightConjuncts,
        snapshot,
        ctx
      );
      if (rightScan.indexOp) indexScanOps.push(rightScan.indexOp);

      const rightNullShape: Record<string, SqlValue> = {};
      for (const c of jr.table.schema.columns) {
        rightNullShape[c.name.toLowerCase()] = null;
      }

      const equiPair = this.extractEquiJoinPair(
        jr.join.onExpr,
        baseAlias,
        jr.alias,
        ctx
      );

      if (equiPair) {
        const estJoinCost = leftPlanCost + rightScan.cost + 8;
        leftOp = new HashJoinOperator(
          leftOp,
          rightScan.op,
          jr.join.joinType,
          equiPair.leftExpr,
          equiPair.rightExpr,
          jr.join.onExpr,
          jr.alias,
          rightNullShape,
          ctx,
          estJoinCost,
          `${jr.join.joinType} HashJoin on ${equiPair.description}`
        );
        leftPlanCost = estJoinCost;
      } else {
        const estJoinCost =
          leftPlanCost +
          rightScan.cost +
          Math.max(10, baseTable.schema.rowCountEstimate * jr.table.schema.rowCountEstimate * 0.25);
        leftOp = new NestedLoopJoinOperator(
          leftOp,
          rightScan.op,
          jr.join.joinType,
          jr.join.onExpr,
          jr.alias,
          rightNullShape,
          ctx,
          estJoinCost,
          `${jr.join.joinType} NestedLoopJoin`
        );
        leftPlanCost = estJoinCost;
      }
    }

    let currentOp = leftOp;
    let currentCost = leftPlanCost;

    // Residual WHERE filter (cross-table or LEFT JOIN right-table predicates)
    const residualExpr = combineAndConjuncts(residualConjuncts);
    if (residualExpr) {
      currentCost += 2.0;
      currentOp = new FilterOperator(
        currentOp,
        residualExpr,
        ctx,
        currentCost,
        'Residual WHERE predicate'
      );
    }

    // Aggregation
    if (hasGroupOrAgg) {
      const aggList: Array<Extract<ExprAst, { kind: 'aggregate' }>> = [];
      for (const it of stmt.items) {
        if (it.kind === 'expr') collectAggregates(it.expr, aggList);
      }
      if (stmt.having) collectAggregates(stmt.having, aggList);
      for (const o of stmt.orderBy) collectAggregates(o.expr, aggList);

      currentCost += 5.0;
      currentOp = new AggregateOperator(
        currentOp,
        stmt.groupBy,
        aggList,
        stmt.having,
        ctx,
        currentCost
      );
    }

    // Sort
    if (stmt.orderBy.length > 0 && !hnswSatisfiedOrder) {
      currentCost += 4.5;
      currentOp = new SortOperator(
        currentOp,
        stmt.orderBy,
        aliasExprMap,
        ctx,
        currentCost
      );
    }

    // Limit / Offset (must run after DISTINCT deduplication when DISTINCT is present)
    if (!stmt.distinct && (stmt.limit !== undefined || stmt.offset !== undefined)) {
      currentCost += 0.2;
      currentOp = new LimitOperator(
        currentOp,
        stmt.limit ?? Number.MAX_SAFE_INTEGER,
        stmt.offset ?? 0,
        currentCost
      );
    }

    // Projection
    const { outputColumns, specs } = this.buildProjectionSpecs(
      stmt.items,
      aliasOrder,
      aliasToTable,
      ctx
    );
    currentCost += 0.5;
    let finalOp: VolcanoOperator = new ProjectionOperator(
      currentOp,
      outputColumns,
      specs,
      stmt.distinct,
      currentCost
    );

    if (stmt.distinct && (stmt.limit !== undefined || stmt.offset !== undefined)) {
      currentCost += 0.2;
      finalOp = new LimitOperator(
        finalOp,
        stmt.limit ?? Number.MAX_SAFE_INTEGER,
        stmt.offset ?? 0,
        currentCost
      );
    }

    return {
      root: finalOp,
      columns: outputColumns,
      collectTraces: () => ({
        btreeTrace: indexScanOps.find((op) => op.trace !== null)?.trace ?? undefined,
        hnswTrace: hnswScanOp?.trace ?? undefined,
      }),
    };
  }

  planSingleTableScan(
    table: InternalTableEntry,
    alias: string,
    whereExpr: ExprAst | undefined,
    snapshot: Snapshot
  ): {
    op: VolcanoOperator;
    ctx: EvalContext;
    getBTreeTrace: () => BTreeTraversalTrace | undefined;
  } {
    const metricMap = new Map<string, VectorDistanceMetric>();
    for (const idx of this.indexes.values()) {
      if (
        idx.def.type === 'HNSW' &&
        idx.def.tableName.toLowerCase() === table.schema.name.toLowerCase()
      ) {
        metricMap.set(idx.def.columnName.toLowerCase(), idx.def.metric ?? 'cosine');
      }
    }
    const ctx: EvalContext = {
      catalog: this.catalog,
      indexes: this.indexes,
      aliasToTable: new Map([[alias.toLowerCase(), table.schema.name]]),
      aliasToMetric: new Map([[alias.toLowerCase(), metricMap]]),
    };
    const conjuncts = whereExpr ? splitAndConjuncts(whereExpr) : [];
    const scan = this.planBaseRelationScan(table, alias, conjuncts, snapshot, ctx);
    return {
      op: scan.op,
      ctx,
      getBTreeTrace: () => scan.indexOp?.trace ?? undefined,
    };
  }

  private tryBuildHnswScan(
    table: InternalTableEntry,
    alias: string,
    orderItem: OrderByItemAst,
    aliasExprMap: Map<string, ExprAst>,
    limit: number | undefined,
    hasFilter: boolean,
    snapshot: Snapshot,
    ctx: EvalContext
  ): { op: HnswVectorScanOperator; cost: number } | null {
    let targetExpr = orderItem.expr;
    if (targetExpr.kind === 'column' && !targetExpr.table) {
      const aliased = aliasExprMap.get(targetExpr.name.toLowerCase());
      if (aliased) targetExpr = aliased;
    }

    if (targetExpr.kind !== 'binary' || targetExpr.op !== '<->') {
      return null;
    }

    let colExpr: Extract<ExprAst, { kind: 'column' }> | null = null;
    let queryExpr: ExprAst | null = null;

    if (targetExpr.left.kind === 'column' && isConstantExpr(targetExpr.right)) {
      colExpr = targetExpr.left;
      queryExpr = targetExpr.right;
    } else if (targetExpr.right.kind === 'column' && isConstantExpr(targetExpr.left)) {
      colExpr = targetExpr.right;
      queryExpr = targetExpr.left;
    }

    if (!colExpr || !queryExpr) return null;
    if (colExpr.table && colExpr.table.toLowerCase() !== alias.toLowerCase()) {
      return null;
    }

    const hnswEntry = this.findHnswIndex(table.schema.name, colExpr.name);
    if (!hnswEntry || !hnswEntry.hnsw) return null;

    const rawQuery = evalExpression(queryExpr, null, ctx);
    let queryVec: Float32Array | number[];
    if (typeof rawQuery === 'string') {
      queryVec = generateDeterministicEmbedding(rawQuery, hnswEntry.hnsw.dimensions);
    } else if (Array.isArray(rawQuery)) {
      queryVec = rawQuery;
    } else {
      return null;
    }

    const rowCount = Math.max(1, table.schema.rowCountEstimate);
    const pageCount = Math.max(1, table.schema.pageIds.length);
    const k = limit ?? Math.min(20, rowCount);

    const hnswCost = Math.max(1.5, Math.log2(rowCount + 2) * 2.2 + k * 0.15);
    const seqSortCost = pageCount * 10 + rowCount * 0.5 + rowCount * Math.log2(rowCount + 1);
    if (hnswCost >= seqSortCost) return null;

    const op = new HnswVectorScanOperator(
      table,
      alias,
      hnswEntry,
      queryVec,
      k,
      hasFilter,
      this.bufferPool,
      this.txManager,
      snapshot,
      hnswCost,
      `HNSW ANN search (k=${k}, metric=${hnswEntry.def.metric ?? 'cosine'}) on ${hnswEntry.def.name}`
    );

    return { op, cost: hnswCost };
  }

  private planBaseRelationScan(
    table: InternalTableEntry,
    alias: string,
    conjuncts: ExprAst[],
    snapshot: Snapshot,
    ctx: EvalContext
  ): { op: VolcanoOperator; cost: number; indexOp?: IndexScanOperator } {
    const rowCount = Math.max(1, table.schema.rowCountEstimate);
    const pageCount = Math.max(1, table.schema.pageIds.length);
    const seqCost = pageCount * 10 + rowCount * 0.5;

    interface IndexCandidate {
      mode: 'IndexSeek' | 'IndexRangeScan';
      indexEntry: InternalIndexEntry;
      cost: number;
      seekKey: BTreeKey | null;
      rangeSpec: {
        minKey: BTreeKey;
        maxKey: BTreeKey;
        inclusiveMin: boolean;
        inclusiveMax: boolean;
      } | null;
      consumedIndices: Set<number>;
      detail: string;
    }

    const candidates: IndexCandidate[] = [];

    // 1. Check equality seeks on B+Tree indexes
    for (let i = 0; i < conjuncts.length; i++) {
      const c = conjuncts[i];
      if (c.kind === 'binary' && c.op === '=') {
        let colExpr: Extract<ExprAst, { kind: 'column' }> | null = null;
        let constExpr: ExprAst | null = null;
        if (c.left.kind === 'column' && isConstantExpr(c.right)) {
          colExpr = c.left;
          constExpr = c.right;
        } else if (c.right.kind === 'column' && isConstantExpr(c.left)) {
          colExpr = c.right;
          constExpr = c.left;
        }
        if (colExpr && constExpr) {
          if (colExpr.table && colExpr.table.toLowerCase() !== alias.toLowerCase()) {
            continue;
          }
          const idx = this.findBTreeIndex(table.schema.name, colExpr.name);
          if (idx && idx.btree) {
            const rawVal = evalExpression(constExpr, null, ctx);
            const key = toBTreeKey(rawVal);
            if (key !== null) {
              const seekCost = Math.max(
                0.8,
                Math.log2(rowCount + 2) * 0.6 + (idx.def.unique ? 0.4 : 1.2)
              );
              if (seekCost < seqCost) {
                candidates.push({
                  mode: 'IndexSeek',
                  indexEntry: idx,
                  cost: seekCost,
                  seekKey: key,
                  rangeSpec: null,
                  consumedIndices: new Set([i]),
                  detail: `B+Tree point seek ${colExpr.name} = ${formatKeyLiteral(key)}`,
                });
              }
            }
          }
        }
      }
    }

    // 2. Check range predicates on B+Tree indexed columns (combining multiple bounds on same column!)
    const rangeBuckets = new Map<
      string,
      {
        indexEntry: InternalIndexEntry;
        colName: string;
        minKey?: BTreeKey;
        inclusiveMin: boolean;
        maxKey?: BTreeKey;
        inclusiveMax: boolean;
        consumedIndices: Set<number>;
      }
    >();

    const addBound = (
      colName: string,
      idx: InternalIndexEntry,
      conjIdx: number,
      kind: 'min' | 'max',
      val: BTreeKey,
      inclusive: boolean
    ) => {
      const bucketKey = idx.def.name.toLowerCase();
      let bucket = rangeBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          indexEntry: idx,
          colName,
          inclusiveMin: true,
          inclusiveMax: true,
          consumedIndices: new Set(),
        };
        rangeBuckets.set(bucketKey, bucket);
      }
      bucket.consumedIndices.add(conjIdx);
      if (kind === 'min') {
        if (bucket.minKey === undefined) {
          bucket.minKey = val;
          bucket.inclusiveMin = inclusive;
        } else {
          const cmp = compareBTreeKeys(val, bucket.minKey);
          if (cmp > 0 || (cmp === 0 && !inclusive)) {
            bucket.minKey = val;
            bucket.inclusiveMin = inclusive;
          }
        }
      } else {
        if (bucket.maxKey === undefined) {
          bucket.maxKey = val;
          bucket.inclusiveMax = inclusive;
        } else {
          const cmp = compareBTreeKeys(val, bucket.maxKey);
          if (cmp < 0 || (cmp === 0 && !inclusive)) {
            bucket.maxKey = val;
            bucket.inclusiveMax = inclusive;
          }
        }
      }
    };

    for (let i = 0; i < conjuncts.length; i++) {
      const c = conjuncts[i];
      if (c.kind === 'between' && !c.negated && c.expr.kind === 'column') {
        if (c.expr.table && c.expr.table.toLowerCase() !== alias.toLowerCase()) continue;
        if (!isConstantExpr(c.low) || !isConstantExpr(c.high)) continue;
        const idx = this.findBTreeIndex(table.schema.name, c.expr.name);
        if (!idx) continue;
        const lowKey = toBTreeKey(evalExpression(c.low, null, ctx));
        const highKey = toBTreeKey(evalExpression(c.high, null, ctx));
        if (lowKey !== null && highKey !== null) {
          addBound(c.expr.name, idx, i, 'min', lowKey, true);
          addBound(c.expr.name, idx, i, 'max', highKey, true);
        }
      } else if (
        c.kind === 'binary' &&
        (c.op === '>' || c.op === '>=' || c.op === '<' || c.op === '<=')
      ) {
        let colExpr: Extract<ExprAst, { kind: 'column' }> | null = null;
        let valExpr: ExprAst | null = null;
        let op = c.op;
        if (c.left.kind === 'column' && isConstantExpr(c.right)) {
          colExpr = c.left;
          valExpr = c.right;
        } else if (c.right.kind === 'column' && isConstantExpr(c.left)) {
          colExpr = c.right;
          valExpr = c.left;
          op = flipComparisonOp(c.op);
        }
        if (!colExpr || !valExpr) continue;
        if (colExpr.table && colExpr.table.toLowerCase() !== alias.toLowerCase()) continue;
        const idx = this.findBTreeIndex(table.schema.name, colExpr.name);
        if (!idx) continue;
        const key = toBTreeKey(evalExpression(valExpr, null, ctx));
        if (key === null) continue;
        if (op === '>' || op === '>=') {
          addBound(colExpr.name, idx, i, 'min', key, op === '>=');
        } else {
          addBound(colExpr.name, idx, i, 'max', key, op === '<=');
        }
      }
    }

    for (const bucket of rangeBuckets.values()) {
      const sampleKey = bucket.minKey ?? bucket.maxKey!;
      const isNum = typeof sampleKey === 'number';
      const minKey = bucket.minKey ?? (isNum ? Number.NEGATIVE_INFINITY : '');
      const maxKey = bucket.maxKey ?? (isNum ? Number.POSITIVE_INFINITY : '\uffff'.repeat(32));
      const estMatched = Math.max(1, Math.ceil(rowCount * 0.25));
      const rangeCost = Math.max(1.2, Math.log2(rowCount + 2) * 0.8 + estMatched * 0.15);
      if (rangeCost < seqCost) {
        candidates.push({
          mode: 'IndexRangeScan',
          indexEntry: bucket.indexEntry,
          cost: rangeCost,
          seekKey: null,
          rangeSpec: {
            minKey,
            maxKey,
            inclusiveMin: bucket.inclusiveMin,
            inclusiveMax: bucket.inclusiveMax,
          },
          consumedIndices: bucket.consumedIndices,
          detail: `B+Tree range scan on ${bucket.colName} [${
            bucket.minKey !== undefined ? formatKeyLiteral(bucket.minKey) : '-∞'
          } .. ${
            bucket.maxKey !== undefined ? formatKeyLiteral(bucket.maxKey) : '+∞'
          }]`,
        });
      }
    }

    // Pick lowest-cost scan plan
    candidates.sort((a, b) => a.cost - b.cost);
    const best = candidates[0];

    if (best) {
      const indexOp = new IndexScanOperator(
        best.mode,
        table,
        alias,
        best.indexEntry,
        best.seekKey,
        best.rangeSpec,
        this.bufferPool,
        this.txManager,
        snapshot,
        best.cost,
        best.detail
      );

      const remaining = conjuncts.filter((_, idx) => !best.consumedIndices.has(idx));
      const remExpr = combineAndConjuncts(remaining);
      if (remExpr) {
        const filterCost = best.cost + 1.5;
        return {
          op: new FilterOperator(
            indexOp,
            remExpr,
            ctx,
            filterCost,
            'Post-index residual filter'
          ),
          cost: filterCost,
          indexOp,
        };
      }
      return { op: indexOp, cost: best.cost, indexOp };
    }

    const seqOp = new SeqScanOperator(
      table,
      alias,
      this.bufferPool,
      this.txManager,
      snapshot,
      seqCost
    );
    const fullFilter = combineAndConjuncts(conjuncts);
    if (fullFilter) {
      const filterCost = seqCost + 2.0;
      return {
        op: new FilterOperator(seqOp, fullFilter, ctx, filterCost, 'Table filter predicate'),
        cost: filterCost,
      };
    }
    return { op: seqOp, cost: seqCost };
  }

  private extractEquiJoinPair(
    onExpr: ExprAst,
    leftAliasesJoinedSoFar: string,
    rightAlias: string,
    ctx: EvalContext
  ): { leftExpr: ExprAst; rightExpr: ExprAst; description: string } | null {
    const conjuncts = splitAndConjuncts(onExpr);
    const rightLower = rightAlias.toLowerCase();
    const leftSet = new Set([leftAliasesJoinedSoFar.toLowerCase()]);
    for (const alias of ctx.aliasToTable.keys()) {
      if (alias !== rightLower) {
        leftSet.add(alias);
      }
    }

    for (const c of conjuncts) {
      if (c.kind === 'binary' && c.op === '=') {
        const lRefs = new Set<string>();
        const rRefs = new Set<string>();
        collectReferencedAliases(c.left, lRefs);
        collectReferencedAliases(c.right, rRefs);

        const lIsRightOnly = lRefs.size === 1 && lRefs.has(rightLower);
        const rIsRightOnly = rRefs.size === 1 && rRefs.has(rightLower);
        const lIsLeft =
          lRefs.size >= 1 &&
          Array.from(lRefs).every((r) => leftSet.has(r));
        const rIsLeft =
          rRefs.size >= 1 &&
          Array.from(rRefs).every((r) => leftSet.has(r));

        if (lIsLeft && rIsRightOnly) {
          return {
            leftExpr: c.left,
            rightExpr: c.right,
            description: `${exprToShortString(c.left)} = ${exprToShortString(c.right)}`,
          };
        }
        if (rIsLeft && lIsRightOnly) {
          return {
            leftExpr: c.right,
            rightExpr: c.left,
            description: `${exprToShortString(c.right)} = ${exprToShortString(c.left)}`,
          };
        }
      }
    }
    return null;
  }

  private buildProjectionSpecs(
    items: SelectItemAst[],
    aliasOrder: string[],
    aliasToTable: Map<string, string>,
    ctx: EvalContext
  ): { outputColumns: string[]; specs: ProjectedColumnSpec[] } {
    const rawSpecs: Array<{
      baseName: string;
      qualifier?: string;
      hasExplicitAlias: boolean;
      evaluate: (row: EvalRow) => SqlValue;
    }> = [];

    for (const item of items) {
      if (item.kind === 'star') {
        const targetAliases = item.table
          ? [item.table.toLowerCase()]
          : aliasOrder;
        for (const al of targetAliases) {
          const tblName = aliasToTable.get(al);
          if (!tblName) {
            throw new Error(`Unknown table/alias '${item.table}' in SELECT *`);
          }
          const table = this.requireTable(tblName);
          for (const col of table.schema.columns) {
            const colName = col.name;
            rawSpecs.push({
              baseName: colName,
              qualifier: aliasOrder.length > 1 ? al : undefined,
              hasExplicitAlias: false,
              evaluate: (row) => resolveColumnValue(row, al, colName),
            });
          }
        }
        continue;
      }

      const expr = item.expr;
      const baseName = item.alias ?? item.rawLabel;
      const qualifier =
        !item.alias && expr.kind === 'column' ? expr.table : undefined;
      rawSpecs.push({
        baseName,
        qualifier,
        hasExplicitAlias: Boolean(item.alias),
        evaluate: (row) => {
          const aggMap = getAggLookup(row);
          if (
            row.precomputedDistance !== undefined &&
            expr.kind === 'binary' &&
            expr.op === '<->'
          ) {
            // Only reuse precomputed distance if exact query matches; safe to compute directly as well
            return evalExpression(expr, row, ctx, aggMap);
          }
          return evalExpression(expr, row, ctx, aggMap);
        },
      });
    }

    // Disambiguate colliding unaliased column names
    const nameCounts = new Map<string, number>();
    for (const sp of rawSpecs) {
      const k = sp.baseName.toLowerCase();
      nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
    }

    const usedNames = new Set<string>();
    const outputColumns: string[] = [];
    const specs: ProjectedColumnSpec[] = [];

    for (const sp of rawSpecs) {
      let finalName = sp.baseName;
      if (
        !sp.hasExplicitAlias &&
        (nameCounts.get(sp.baseName.toLowerCase()) ?? 0) > 1 &&
        sp.qualifier
      ) {
        finalName = `${sp.qualifier}.${sp.baseName}`;
      }
      if (usedNames.has(finalName)) {
        let suffix = 2;
        while (usedNames.has(`${finalName}_${suffix}`)) suffix++;
        finalName = `${finalName}_${suffix}`;
      }
      usedNames.add(finalName);
      outputColumns.push(finalName);
      specs.push({ outputName: finalName, evaluate: sp.evaluate });
    }

    return { outputColumns, specs };
  }

  private requireTable(name: string): InternalTableEntry {
    const entry = this.catalog.get(name.toLowerCase());
    if (!entry) {
      throw new Error(`Table '${name}' does not exist`);
    }
    return entry;
  }
}

function flipComparisonOp(op: '>' | '>=' | '<' | '<='): '>' | '>=' | '<' | '<=' {
  switch (op) {
    case '>':
      return '<';
    case '>=':
      return '<=';
    case '<':
      return '>';
    case '<=':
      return '>=';
  }
}

function toBTreeKey(val: SqlValue): BTreeKey | null {
  if (val === null || Array.isArray(val)) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

function formatKeyLiteral(key: BTreeKey): string {
  return typeof key === 'string' ? `'${key}'` : String(key);
}

function exprToShortString(expr: ExprAst): string {
  if (expr.kind === 'column') {
    return expr.table ? `${expr.table}.${expr.name}` : expr.name;
  }
  if (expr.kind === 'literal') {
    return typeof expr.value === 'string'
      ? `'${expr.value}'`
      : String(expr.value);
  }
  return 'expr';
}

function formatExplainTreeLines(
  node: ExplainNode,
  depth = 0,
  lines: string[] = []
): string[] {
  const indent = depth === 0 ? '' : `${'  '.repeat(depth)}-> `;
  const target = node.relation ? ` on ${node.relation}` : '';
  const idx = node.indexName ? ` using ${node.indexName}` : '';
  const detail = node.detail ? ` [${node.detail}]` : '';
  lines.push(
    `${indent}${node.operator}${target}${idx} (cost=${node.estimatedCost.toFixed(2)})${detail}`
  );
  for (const child of node.children) {
    formatExplainTreeLines(child, depth + 1, lines);
  }
  return lines;
}

// ============================================================================
// 6. AetherDatabase Engine Facade
// ============================================================================

/**
 * Unified relational + HNSW vector database engine coordinating 4KB binary
 * Slotted Pages, LRU-K BufferPool, B+Tree & HNSW indexes, MVCC Snapshot Isolation,
 * ARIES 3-phase crash recovery, Cost-Based Optimizer, and Volcano execution.
 */
export class AetherDatabase {
  public readonly disk: VirtualDisk;
  public readonly bufferPool: BufferPoolManager;
  public readonly txManager: TransactionAndRecoveryManager;

  private catalog: Map<string, InternalTableEntry> = new Map();
  private indexes: Map<string, InternalIndexEntry> = new Map();
  private pageRelations: Map<number, string> = new Map();

  private activeSessionTxId: number | null = null;
  private lastRecoveryReport: AriesRecoveryReport | null = null;

  /** Deferred HNSW deletions per active transaction until COMMIT. */
  private pendingHnswDeletes: Map<
    number,
    Array<{ indexName: string; docId: number | string }>
  > = new Map();

  /** Optional reset callback wired by preset bootstrapper. */
  public resetToDefault?: () => void;

  /** Clears all disk pages, buffer pool frames, transactions, WAL, and catalog metadata. */
  public resetEngine(): void {
    this.bufferPool.reset();
    this.disk.importSnapshot({ nextPageId: 1, pages: [] });
    this.txManager.reset();
    this.catalog.clear();
    this.indexes.clear();
    this.pageRelations.clear();
    this.activeSessionTxId = null;
    this.lastRecoveryReport = null;
    this.pendingHnswDeletes.clear();
  }

  constructor(bufferPoolCapacity = 48) {
    this.disk = new VirtualDisk();
    this.bufferPool = new BufferPoolManager(this.disk, bufferPoolCapacity, 2);
    this.txManager = new TransactionAndRecoveryManager();
  }

  /**
   * Executes one or more semicolon-separated SQL statements.
   * Auto-commits if no `explicitTxId` and no active `BEGIN` session transaction.
   */
  public execute(sql: string, explicitTxId?: number): QueryExecutionResult {
    const startMs = performance.now();

    if (this.txManager.isCrashed) {
      const msg =
        'Engine is in CRASHED state after sudden power failure. Run ARIES Recovery before executing SQL.';
      return {
        ok: false,
        commandType: 'SYSTEM',
        columns: [],
        rows: [],
        rowCount: 0,
        message: msg,
        error: msg,
        executionTimeUs: Math.round((performance.now() - startMs) * 1000),
      };
    }

    try {
      const tokens = tokenizeSql(sql);
      const parser = new SqlParser(tokens);
      const statements = parser.parseStatements();

      if (statements.length === 0) {
        return {
          ok: true,
          commandType: 'SYSTEM',
          columns: [],
          rows: [],
          rowCount: 0,
          message: 'No SQL statements to execute.',
          executionTimeUs: Math.round((performance.now() - startMs) * 1000),
        };
      }

      let lastResult: QueryExecutionResult | null = null;
      let lastMeaningfulResult: QueryExecutionResult | null = null;

      for (const stmt of statements) {
        const res = this.executeSingleStatement(stmt, explicitTxId);
        lastResult = res;
        if (
          res.rows.length > 0 ||
          res.explainPlan !== undefined ||
          res.btreeTrace !== undefined ||
          res.hnswTrace !== undefined ||
          stmt.kind === 'VACUUM' ||
          stmt.kind === 'CHECKPOINT' ||
          stmt.kind === 'SELECT' ||
          stmt.kind === 'EXPLAIN'
        ) {
          lastMeaningfulResult = res;
        }
      }

      const chosen = lastResult ?? lastMeaningfulResult!;
      const totalUs = Math.round((performance.now() - startMs) * 1000);
      if (statements.length > 1) {
        const prefix = `Executed ${statements.length} statements.`;
        return {
          ...chosen,
          btreeTrace: chosen.btreeTrace ?? lastMeaningfulResult?.btreeTrace,
          hnswTrace: chosen.hnswTrace ?? lastMeaningfulResult?.hnswTrace,
          explainPlan: chosen.explainPlan ?? lastMeaningfulResult?.explainPlan,
          message: chosen.message.startsWith(prefix)
            ? chosen.message
            : `${prefix} ${chosen.message}`,
          executionTimeUs: totalUs,
        };
      }

      return {
        ...chosen,
        executionTimeUs: totalUs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        commandType: 'SYSTEM',
        columns: [],
        rows: [],
        rowCount: 0,
        message: msg,
        error: msg,
        executionTimeUs: Math.round((performance.now() - startMs) * 1000),
      };
    }
  }

  public beginTransaction(): TransactionInfo {
    if (this.txManager.isCrashed) {
      throw new Error('Cannot begin transaction while crashed; run ARIES recovery first.');
    }
    return this.txManager.beginTransaction();
  }

  public commitTransaction(txId: number): WalRecord {
    const rec = this.txManager.commitTransaction(txId);
    const pending = this.pendingHnswDeletes.get(txId);
    if (pending) {
      for (const item of pending) {
        const idx = this.indexes.get(item.indexName.toLowerCase());
        idx?.hnsw?.deleteByDocId(item.docId);
      }
      this.pendingHnswDeletes.delete(txId);
    }
    if (this.activeSessionTxId === txId) {
      this.activeSessionTxId = null;
    }
    return rec;
  }

  public rollbackTransaction(txId: number): WalRecord {
    this.pendingHnswDeletes.delete(txId);
    const touchedTables = new Set<string>();
    const rec = this.txManager.abortTransaction(txId, this.bufferPool, (undone) => {
      if (undone.tableName) {
        touchedTables.add(undone.tableName.toLowerCase());
      }
      if (undone.type === 'INSERT' && undone.tableName && undone.afterImage) {
        this.removeTupleFromBTrees(undone.tableName, undone.afterImage);
      } else if (undone.type === 'UPDATE' && undone.tableName && undone.afterImage) {
        this.removeTupleFromBTrees(undone.tableName, undone.afterImage);
        if (undone.beforeImage) {
          this.ensureTupleInBTrees(undone.tableName, undone.beforeImage);
        }
      } else if (undone.type === 'DELETE' && undone.tableName && undone.beforeImage) {
        this.ensureTupleInBTrees(undone.tableName, undone.beforeImage);
      }
    });

    for (const tbl of touchedTables) {
      this.rebuildHnswIndexesForTable(tbl);
    }

    if (this.activeSessionTxId === txId) {
      this.activeSessionTxId = null;
    }
    return rec;
  }

  public runVacuum(tableName?: string): VacuumResult {
    const targets: InternalTableEntry[] = [];
    if (tableName) {
      const entry = this.catalog.get(tableName.toLowerCase());
      if (!entry) {
        throw new Error(`Table '${tableName}' does not exist`);
      }
      targets.push(entry);
    } else {
      targets.push(...this.catalog.values());
    }

    let totalReclaimedTuples = 0;
    let totalReclaimedBytes = 0;
    const allPagesCompacted: number[] = [];

    for (const table of targets) {
      const res = this.txManager.runVacuum(
        this.bufferPool,
        table.schema.pageIds,
        table.schema.name,
        (ctid, tuple) => {
          this.removeTupleFromBTrees(table.schema.name, { ...tuple, ctid });
        }
      );
      totalReclaimedTuples += res.reclaimedTuples;
      totalReclaimedBytes += res.reclaimedBytes;
      for (const pid of res.pagesCompacted) {
        if (!allPagesCompacted.includes(pid)) {
          allPagesCompacted.push(pid);
        }
      }
      this.refreshTableRowEstimate(table);
      this.rebuildHnswIndexesForTable(table.schema.name);
    }

    return {
      reclaimedTuples: totalReclaimedTuples,
      reclaimedBytes: totalReclaimedBytes,
      pagesCompacted: allPagesCompacted.sort((a, b) => a - b),
    };
  }

  public simulatePowerFailureCrash(): CrashSimulationResult {
    this.activeSessionTxId = null;
    this.pendingHnswDeletes.clear();
    return this.txManager.simulatePowerFailureCrash(this.bufferPool);
  }

  public runAriesRecovery(): AriesRecoveryReport {
    this.activeSessionTxId = null;
    this.pendingHnswDeletes.clear();
    const report = this.txManager.runAriesRecovery(this.bufferPool);
    this.rebuildAllIndexesFromHeap();
    for (const table of this.catalog.values()) {
      this.refreshTableRowEstimate(table);
    }
    this.lastRecoveryReport = report;
    return report;
  }

  public getCatalogSnapshot(): CatalogSnapshot {
    return {
      tables: Array.from(this.catalog.values()).map((entry) => ({
        ...entry.schema,
        columns: entry.schema.columns.map((c) => ({ ...c })),
        pageIds: [...entry.schema.pageIds],
      })),
      indexes: Array.from(this.indexes.values()).map((idx) => ({ ...idx.def })),
    };
  }

  public getBufferPoolMetrics(): BufferPoolMetrics {
    return this.bufferPool.getMetrics();
  }

  public inspectPage(pageId: number): PageInspectionReport | null {
    return this.bufferPool.inspectPage(pageId, this.getPageRelationName(pageId));
  }

  public listPageIds(): number[] {
    return this.bufferPool.listKnownPageIds();
  }

  public flushAllPages(): number {
    return this.bufferPool.flushAll();
  }

  public corruptPageByteForTest(
    pageId: number,
    offset: number
  ): PageInspectionReport | null {
    const known = this.listPageIds();
    if (!known.includes(pageId)) {
      return null;
    }
    const safeOffset = Math.max(0, Math.min(PAGE_SIZE - 1, Math.floor(offset)));
    const page = this.bufferPool.fetchPage(pageId, this.getPageRelationName(pageId));
    try {
      page.data[safeOffset] = (page.data[safeOffset] ^ 0x01) & 0xff;
    } finally {
      this.bufferPool.unpinPage(pageId, false);
    }
    return this.inspectPage(pageId);
  }

  public getBTreeSnapshot(indexName?: string): BTreeSnapshot | null {
    if (indexName) {
      const found = this.indexes.get(indexName.toLowerCase());
      return found?.btree ? found.btree.getSnapshot() : null;
    }
    for (const idx of this.indexes.values()) {
      if (idx.btree) return idx.btree.getSnapshot();
    }
    return null;
  }

  public getHnswSnapshot(indexName?: string): HnswSnapshot | null {
    if (indexName) {
      const found = this.indexes.get(indexName.toLowerCase());
      return found?.hnsw ? found.hnsw.getSnapshot() : null;
    }
    for (const idx of this.indexes.values()) {
      if (idx.hnsw) return idx.hnsw.getSnapshot();
    }
    return null;
  }

  public getActiveTransactions(): TransactionInfo[] {
    return this.txManager
      .getAllTransactions()
      .filter((tx) => tx.state === 'ACTIVE');
  }

  public getAllTransactions(): TransactionInfo[] {
    return this.txManager.getAllTransactions();
  }

  public getWalRecords(limit?: number): WalRecord[] {
    return this.txManager.getWalRecords(limit);
  }

  public getIsCrashed(): boolean {
    return this.txManager.isCrashed;
  }

  public getLastRecoveryReport(): AriesRecoveryReport | null {
    return this.lastRecoveryReport;
  }

  public getPageRelationName(pageId: number): string | undefined {
    return this.pageRelations.get(pageId);
  }

  public getTableRows(
    tableName: string,
    txId?: number
  ): Record<string, SqlValue>[] {
    const table = this.catalog.get(tableName.toLowerCase());
    if (!table) {
      throw new Error(`Table '${tableName}' does not exist`);
    }
    const snapshot = this.resolveReadSnapshot(txId);
    const rows: Record<string, SqlValue>[] = [];

    for (const pageId of table.schema.pageIds) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      try {
        for (const tuple of page.getAllTuples(true)) {
          if (this.txManager.isTupleVisible(tuple, snapshot)) {
            rows.push({ ...tuple.data });
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }
    return rows;
  }

  // --------------------------------------------------------------------------
  // Statement Execution Helpers
  // --------------------------------------------------------------------------

  private executeSingleStatement(
    stmt: StatementAst,
    explicitTxId?: number
  ): QueryExecutionResult {
    const stmtStart = performance.now();

    if (stmt.kind === 'BEGIN') {
      if (explicitTxId !== undefined) {
        const existing = this.txManager.getTransaction(explicitTxId);
        if (!existing || existing.state !== 'ACTIVE') {
          throw new Error(`Explicit transaction ${explicitTxId} is not ACTIVE`);
        }
        return {
          ok: true,
          commandType: 'BEGIN',
          columns: [],
          rows: [],
          rowCount: 0,
          message: `Using active transaction #${existing.txId}`,
          snapshotTxId: existing.txId,
          executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
        };
      }
      if (this.activeSessionTxId !== null) {
        const cur = this.txManager.getTransaction(this.activeSessionTxId);
        if (cur && cur.state === 'ACTIVE') {
          throw new Error(`Session transaction #${cur.txId} is already active`);
        }
      }
      const tx = this.beginTransaction();
      this.activeSessionTxId = tx.txId;
      return {
        ok: true,
        commandType: 'BEGIN',
        columns: [],
        rows: [],
        rowCount: 0,
        message: `Started transaction #${tx.txId} (snapshot xmax=${tx.snapshot.xmax})`,
        snapshotTxId: tx.txId,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    if (stmt.kind === 'COMMIT') {
      const targetTxId = explicitTxId ?? this.activeSessionTxId;
      if (targetTxId === null) {
        throw new Error('No active transaction to COMMIT');
      }
      const rec = this.commitTransaction(targetTxId);
      return {
        ok: true,
        commandType: 'COMMIT',
        columns: [],
        rows: [],
        rowCount: 0,
        message: `Committed transaction #${targetTxId} at LSN ${rec.lsn}`,
        snapshotTxId: targetTxId,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    if (stmt.kind === 'ROLLBACK') {
      const targetTxId = explicitTxId ?? this.activeSessionTxId;
      if (targetTxId === null) {
        throw new Error('No active transaction to ROLLBACK');
      }
      const rec = this.rollbackTransaction(targetTxId);
      return {
        ok: true,
        commandType: 'ROLLBACK',
        columns: [],
        rows: [],
        rowCount: 0,
        message: `Rolled back transaction #${targetTxId} (ABORT LSN ${rec.lsn})`,
        snapshotTxId: targetTxId,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    if (stmt.kind === 'VACUUM') {
      const vac = this.runVacuum(stmt.tableName);
      return {
        ok: true,
        commandType: 'VACUUM',
        columns: ['reclaimed_tuples', 'reclaimed_bytes', 'pages_compacted'],
        rows: [
          {
            reclaimed_tuples: vac.reclaimedTuples,
            reclaimed_bytes: vac.reclaimedBytes,
            pages_compacted: vac.pagesCompacted.join(', ') || 'none',
          },
        ],
        rowCount: vac.reclaimedTuples,
        message: `VACUUM complete: reclaimed ${vac.reclaimedTuples} dead tuple(s) (${vac.reclaimedBytes} bytes) across ${vac.pagesCompacted.length} page(s)`,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    if (stmt.kind === 'CHECKPOINT') {
      const cp = this.txManager.checkpoint(this.bufferPool);
      return {
        ok: true,
        commandType: 'CHECKPOINT',
        columns: [],
        rows: [],
        rowCount: 0,
        message: `Checkpoint complete: flushed all dirty pages to VirtualDisk up to LSN ${cp.flushedLsn}`,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    if (stmt.kind === 'CREATE_TABLE') {
      return this.execCreateTable(stmt, stmtStart);
    }
    if (stmt.kind === 'DROP_TABLE') {
      return this.execDropTable(stmt, stmtStart);
    }
    if (stmt.kind === 'CREATE_INDEX') {
      return this.execCreateIndex(stmt, stmtStart);
    }

    if (stmt.kind === 'SELECT' || stmt.kind === 'EXPLAIN') {
      const selectAst = stmt.kind === 'EXPLAIN' ? stmt.query : stmt;
      const isExplainOnly = stmt.kind === 'EXPLAIN' && !stmt.analyze;
      const txId = explicitTxId ?? this.activeSessionTxId ?? undefined;
      const snapshot = this.resolveReadSnapshot(txId);

      const cbo = new CostBasedOptimizer(
        this.catalog,
        this.indexes,
        this.bufferPool,
        this.txManager
      );
      const plan = cbo.buildSelectPlan(selectAst, snapshot);

      if (isExplainOnly) {
        const explainPlan = plan.root.getExplainNode();
        const planLines = formatExplainTreeLines(explainPlan);
        const rows = planLines.map((line) => ({ 'QUERY PLAN': line }));
        return {
          ok: true,
          commandType: 'EXPLAIN',
          columns: ['QUERY PLAN'],
          rows,
          rowCount: rows.length,
          message: `Generated physical execution plan (${rows.length} node(s))`,
          explainPlan,
          snapshotTxId: snapshot.txId || undefined,
          executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
        };
      }

      const rows: Record<string, SqlValue>[] = [];
      plan.root.open();
      try {
        let outRow = plan.root.next();
        while (outRow !== null) {
          rows.push(outRow.relations.__out ?? {});
          outRow = plan.root.next();
        }
      } finally {
        plan.root.close();
      }

      const explainPlan = plan.root.getExplainNode();
      const traces = plan.collectTraces();
      const cmdType: SqlCommandType = stmt.kind === 'EXPLAIN' ? 'EXPLAIN' : 'SELECT';

      return {
        ok: true,
        commandType: cmdType,
        columns: plan.columns,
        rows,
        rowCount: rows.length,
        message:
          stmt.kind === 'EXPLAIN'
            ? `EXPLAIN ANALYZE returned ${rows.length} row(s)`
            : `Returned ${rows.length} row(s)`,
        explainPlan,
        btreeTrace: traces.btreeTrace,
        hnswTrace: traces.hnswTrace,
        snapshotTxId: snapshot.txId || undefined,
        executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
      };
    }

    // DML (INSERT / UPDATE / DELETE) runs inside explicit/session tx or transient auto-commit tx
    const activeTx = this.resolveWriteTx(explicitTxId);
    try {
      let result: QueryExecutionResult;
      if (stmt.kind === 'INSERT') {
        result = this.execInsert(stmt, activeTx.tx, stmtStart);
      } else if (stmt.kind === 'UPDATE') {
        result = this.execUpdate(stmt, activeTx.tx, stmtStart);
      } else if (stmt.kind === 'DELETE') {
        result = this.execDelete(stmt, activeTx.tx, stmtStart);
      } else {
        throw new Error(`Unsupported DML statement kind '${stmt.kind}'`);
      }

      if (activeTx.autoCommit) {
        this.commitTransaction(activeTx.tx.txId);
      }
      return result;
    } catch (err) {
      if (activeTx.autoCommit) {
        try {
          this.rollbackTransaction(activeTx.tx.txId);
        } catch {
          // Ignore rollback cleanup failure
        }
      }
      throw err;
    }
  }

  private resolveReadSnapshot(txId?: number): Snapshot {
    if (txId !== undefined && txId > 0) {
      const tx = this.txManager.getTransaction(txId);
      if (!tx) {
        throw new Error(`Transaction ${txId} does not exist`);
      }
      return tx.snapshot;
    }

    const activeTxIds = this.txManager
      .getAllTransactions()
      .filter((t) => t.state === 'ACTIVE')
      .map((t) => t.txId)
      .sort((a, b) => a - b);

    return {
      txId: 0,
      xmin: activeTxIds.length > 0 ? activeTxIds[0] : this.txManager.nextTxId,
      xmax: this.txManager.nextTxId,
      activeTxIds,
    };
  }

  private resolveWriteTx(explicitTxId?: number): {
    tx: TransactionInfo;
    autoCommit: boolean;
  } {
    const existingId = explicitTxId ?? this.activeSessionTxId;
    if (existingId !== null) {
      const tx = this.txManager.getTransaction(existingId);
      if (!tx || tx.state !== 'ACTIVE') {
        throw new Error(`Transaction ${existingId} is not ACTIVE`);
      }
      return { tx, autoCommit: false };
    }
    return { tx: this.txManager.beginTransaction(), autoCommit: true };
  }

  private execCreateTable(
    stmt: CreateTableStmtAst,
    stmtStart: number
  ): QueryExecutionResult {
    const key = stmt.tableName.toLowerCase();
    if (this.catalog.has(key)) {
      if (stmt.ifNotExists) {
        return {
          ok: true,
          commandType: 'CREATE_TABLE',
          columns: [],
          rows: [],
          rowCount: 0,
          message: `Table '${stmt.tableName}' already exists`,
          executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
        };
      }
      throw new Error(`Table '${stmt.tableName}' already exists`);
    }

    const colMap = new Map<string, ColumnDef>();
    let pkCol: string | undefined;
    for (const c of stmt.columns) {
      const cl = c.name.toLowerCase();
      if (colMap.has(cl)) {
        throw new Error(`Duplicate column '${c.name}' in table '${stmt.tableName}'`);
      }
      colMap.set(cl, c);
      if (c.primaryKey) {
        pkCol = c.name;
      }
    }

    const schema: TableSchema = {
      name: stmt.tableName,
      columns: stmt.columns,
      primaryKey: pkCol,
      pageIds: [],
      rowCountEstimate: 0,
      createdAtLsn: Math.max(0, this.txManager.nextLsn - 1),
    };

    this.catalog.set(key, { schema, colMap });

    return {
      ok: true,
      commandType: 'CREATE_TABLE',
      columns: [],
      rows: [],
      rowCount: 0,
      message: `Created table '${stmt.tableName}' (${stmt.columns.length} columns)`,
      executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
    };
  }

  private execDropTable(
    stmt: DropTableStmtAst,
    stmtStart: number
  ): QueryExecutionResult {
    const key = stmt.tableName.toLowerCase();
    const table = this.catalog.get(key);
    if (!table) {
      if (stmt.ifExists) {
        return {
          ok: true,
          commandType: 'DROP_TABLE',
          columns: [],
          rows: [],
          rowCount: 0,
          message: `Table '${stmt.tableName}' does not exist (ignored)`,
          executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
        };
      }
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    for (const [idxKey, idxEntry] of Array.from(this.indexes.entries())) {
      if (idxEntry.def.tableName.toLowerCase() === key) {
        idxEntry.btree?.clear();
        idxEntry.hnsw?.clear();
        this.indexes.delete(idxKey);
      }
    }
    this.catalog.delete(key);

    return {
      ok: true,
      commandType: 'DROP_TABLE',
      columns: [],
      rows: [],
      rowCount: 0,
      message: `Dropped table '${table.schema.name}'`,
      executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
    };
  }

  private execCreateIndex(
    stmt: CreateIndexStmtAst,
    stmtStart: number
  ): QueryExecutionResult {
    const idxKey = stmt.indexName.toLowerCase();
    if (this.indexes.has(idxKey)) {
      if (stmt.ifNotExists) {
        return {
          ok: true,
          commandType: 'CREATE_INDEX',
          columns: [],
          rows: [],
          rowCount: 0,
          message: `Index '${stmt.indexName}' already exists`,
          executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
        };
      }
      throw new Error(`Index '${stmt.indexName}' already exists`);
    }

    const table = this.catalog.get(stmt.tableName.toLowerCase());
    if (!table) {
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    const col = table.colMap.get(stmt.columnName.toLowerCase());
    if (!col) {
      throw new Error(
        `Column '${stmt.columnName}' does not exist on table '${table.schema.name}'`
      );
    }

    const resolvedType: IndexType =
      stmt.indexType ?? (col.type === 'VECTOR' ? 'HNSW' : 'BTREE');

    if (resolvedType === 'HNSW' && col.type !== 'VECTOR') {
      throw new Error(
        `HNSW index requires VECTOR column, but '${col.name}' is ${col.type}`
      );
    }
    if (resolvedType === 'BTREE' && col.type === 'VECTOR') {
      throw new Error(
        `BTREE index is not supported on VECTOR column '${col.name}'; use HNSW`
      );
    }

    const def: IndexDef = {
      name: stmt.indexName,
      tableName: table.schema.name,
      columnName: col.name,
      type: resolvedType,
      unique: stmt.unique,
      order: resolvedType === 'BTREE' ? stmt.order ?? 5 : undefined,
      dimensions:
        resolvedType === 'HNSW' ? col.dimensions ?? DEFAULT_VECTOR_DIM : undefined,
      m: resolvedType === 'HNSW' ? 6 : undefined,
      efConstruction: resolvedType === 'HNSW' ? 24 : undefined,
      metric: resolvedType === 'HNSW' ? 'cosine' : undefined,
    };

    const entry: InternalIndexEntry = { def };
    if (resolvedType === 'BTREE') {
      entry.btree = new BTreeIndex(def.name, def.order ?? 5);
    } else {
      entry.hnsw = new HnswVectorIndex(
        def.name,
        def.dimensions ?? DEFAULT_VECTOR_DIM,
        def.m ?? 6,
        def.efConstruction ?? 24,
        def.metric ?? 'cosine'
      );
    }

    this.indexes.set(idxKey, entry);

    // Populate index from existing live/committed heap tuples
    let lastTrace: BTreeTraversalTrace | undefined;
    const snapshot = this.resolveReadSnapshot(this.activeSessionTxId ?? undefined);
    const seenKeys = new Set<string>();

    for (const pageId of table.schema.pageIds) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      try {
        for (const tuple of page.getAllTuples(true)) {
          const isCreatorAborted =
            tuple.xmin > 0 &&
            this.txManager.getTransaction(tuple.xmin)?.state === 'ABORTED';
          if (isCreatorAborted) continue;
          const isDeleterCommitted =
            tuple.xmax !== null &&
            tuple.xmax !== 0 &&
            this.txManager.getTransaction(tuple.xmax)?.state === 'COMMITTED';
          if (isDeleterCommitted) continue;

          if (entry.btree) {
            const keyVal = toBTreeKey(tuple.data[col.name]);
            if (keyVal !== null) {
              if (stmt.unique && this.txManager.isTupleVisible(tuple, snapshot)) {
                const kSig = `${typeof keyVal}:${String(keyVal)}`;
                if (seenKeys.has(kSig)) {
                  this.indexes.delete(idxKey);
                  throw new Error(
                    `Duplicate key '${keyVal}' violates UNIQUE index '${stmt.indexName}'`
                  );
                }
                seenKeys.add(kSig);
              }
              lastTrace = entry.btree.insert(keyVal, tuple.ctid);
            }
          } else if (entry.hnsw) {
            if (this.txManager.isTupleVisible(tuple, snapshot)) {
              const vec = tuple.data[col.name];
              if (Array.isArray(vec)) {
                const docId = this.extractDocId(table, tuple.data, tuple.ctid);
                const label = this.extractDocLabel(table, tuple.data, docId);
                entry.hnsw.insert(docId, label, vec, tuple.ctid);
              }
            }
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }

    return {
      ok: true,
      commandType: 'CREATE_INDEX',
      columns: [],
      rows: [],
      rowCount: 0,
      message: `Created ${resolvedType} index '${stmt.indexName}' on ${table.schema.name}(${col.name})`,
      btreeTrace: lastTrace,
      executionTimeUs: Math.round((performance.now() - stmtStart) * 1000),
    };
  }

  private execInsert(
    stmt: InsertStmtAst,
    tx: TransactionInfo,
    stmtStart: number
  ): QueryExecutionResult {
    const table = this.catalog.get(stmt.tableName.toLowerCase());
    if (!table) {
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    const targetCols: ColumnDef[] = stmt.columns
      ? stmt.columns.map((colName) => {
          const def = table.colMap.get(colName.toLowerCase());
          if (!def) {
            throw new Error(
              `Column '${colName}' does not exist in table '${table.schema.name}'`
            );
          }
          return def;
        })
      : table.schema.columns;

    const dummyCtx: EvalContext = {
      catalog: this.catalog,
      indexes: this.indexes,
      aliasToTable: new Map(),
      aliasToMetric: new Map(),
    };

    const tableIndexes = this.getTableIndexes(table.schema.name);
    let insertedCount = 0;
    const touchedPages = new Set<number>();
    let combinedBTreeTrace: BTreeTraversalTrace | undefined;

    for (const valueExprs of stmt.rows) {
      if (valueExprs.length !== targetCols.length) {
        throw new Error(
          `INSERT has ${valueExprs.length} values for ${targetCols.length} columns`
        );
      }

      const rowData: Record<string, SqlValue> = {};
      for (const col of table.schema.columns) {
        rowData[col.name] = col.defaultValue !== undefined ? col.defaultValue : null;
      }

      for (let i = 0; i < targetCols.length; i++) {
        const col = targetCols[i];
        const rawVal = evalExpression(valueExprs[i], null, dummyCtx);
        rowData[col.name] = this.coerceColumnValue(rawVal, col);
      }

      // Auto-embed omitted VECTOR columns from concatenated text columns
      for (const col of table.schema.columns) {
        if (col.type === 'VECTOR' && rowData[col.name] === null) {
          const dim = col.dimensions ?? DEFAULT_VECTOR_DIM;
          const textParts: string[] = [];
          for (const tc of table.schema.columns) {
            if (tc.type === 'TEXT') {
              const tv = rowData[tc.name];
              if (typeof tv === 'string' && tv.trim().length > 0) {
                textParts.push(tv.trim());
              }
            }
          }
          if (textParts.length > 0) {
            rowData[col.name] = Array.from(
              generateDeterministicEmbedding(textParts.join(' '), dim)
            );
          }
        }
      }

      // Enforce NOT NULL & PRIMARY KEY / UNIQUE constraints
      for (const col of table.schema.columns) {
        const v = rowData[col.name];
        if ((col.primaryKey || col.nullable === false) && v === null) {
          throw new Error(
            `Column '${col.name}' in table '${table.schema.name}' cannot be NULL`
          );
        }
        if (col.primaryKey) {
          this.assertColumnUnique(table, col.name, v, tx.snapshot);
        }
      }
      for (const idx of tableIndexes) {
        if (idx.def.unique) {
          const val = rowData[idx.def.columnName];
          if (val !== null) {
            this.assertColumnUnique(table, idx.def.columnName, val, tx.snapshot);
          }
        }
      }

      const ctid = this.insertTupleIntoHeap(table, tx.txId, rowData);
      touchedPages.add(ctid.pageId);
      const tupleRecord: TupleRecord = {
        ctid,
        xmin: tx.txId,
        xmax: null,
        data: rowData,
      };

      const walRec = this.txManager.logInsert(
        tx.txId,
        table.schema.name,
        ctid,
        tupleRecord
      );
      this.setPageLsnAndDirty(ctid.pageId, table.schema.name, walRec.lsn);

      // Update secondary indexes
      for (const idx of tableIndexes) {
        if (idx.btree) {
          const key = toBTreeKey(rowData[idx.def.columnName]);
          if (key !== null) {
            const trace = idx.btree.insert(key, ctid);
            combinedBTreeTrace = mergeInsertBTreeTrace(combinedBTreeTrace, trace);
          }
        } else if (idx.hnsw) {
          const vec = rowData[idx.def.columnName];
          if (Array.isArray(vec)) {
            const docId = this.extractDocId(table, rowData, ctid);
            const label = this.extractDocLabel(table, rowData, docId);
            idx.hnsw.insert(docId, label, vec, ctid);
          }
        }
      }

      insertedCount++;
    }

    this.refreshTableRowEstimate(table);
    const execUs = Math.round((performance.now() - stmtStart) * 1000);

    return {
      ok: true,
      commandType: 'INSERT',
      columns: [],
      rows: [],
      rowCount: insertedCount,
      message: `Inserted ${insertedCount} row(s) into '${table.schema.name}'`,
      explainPlan: {
        operator: 'Insert',
        relation: table.schema.name,
        estimatedCost: insertedCount * 1.2,
        actualRows: insertedCount,
        rowsScanned: 0,
        pagesTouched: touchedPages.size,
        executionTimeUs: execUs,
        detail: `Heap insert into ${touchedPages.size} page(s)`,
        children: [],
      },
      btreeTrace: combinedBTreeTrace,
      snapshotTxId: tx.txId,
      executionTimeUs: execUs,
    };
  }

  private execUpdate(
    stmt: UpdateStmtAst,
    tx: TransactionInfo,
    stmtStart: number
  ): QueryExecutionResult {
    const table = this.catalog.get(stmt.tableName.toLowerCase());
    if (!table) {
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    const alias = (stmt.alias ?? table.schema.name).toLowerCase();
    const cbo = new CostBasedOptimizer(
      this.catalog,
      this.indexes,
      this.bufferPool,
      this.txManager
    );
    const plan = cbo.planSingleTableScan(table, alias, stmt.where, tx.snapshot);

    // Materialize matching visible tuples first (avoid Halloween problem)
    const matchedRows: EvalRow[] = [];
    plan.op.open();
    try {
      let r = plan.op.next();
      while (r !== null) {
        matchedRows.push(r);
        r = plan.op.next();
      }
    } finally {
      plan.op.close();
    }

    const tableIndexes = this.getTableIndexes(table.schema.name);
    const touchedPages = new Set<number>();
    let updatedCount = 0;
    let lastBTreeTrace = plan.getBTreeTrace();

    // Pre-check First-Updater-Wins / First-Committer-Wins conflicts before mutating any row.
    for (const row of matchedRows) {
      if (row.tuple) {
        this.assertNoWriteWriteConflict(table.schema.name, row.tuple, tx);
      }
    }

    for (const row of matchedRows) {
      const oldTuple = row.tuple;
      if (!oldTuple) continue;

      const newData: Record<string, SqlValue> = { ...oldTuple.data };
      for (const assign of stmt.assignments) {
        const col = table.colMap.get(assign.column.toLowerCase());
        if (!col) {
          throw new Error(
            `Column '${assign.column}' does not exist in table '${table.schema.name}'`
          );
        }
        const rawVal = evalExpression(assign.expr, row, plan.ctx);
        newData[col.name] = this.coerceColumnValue(rawVal, col);
      }

      for (const col of table.schema.columns) {
        const v = newData[col.name];
        if ((col.primaryKey || col.nullable === false) && v === null) {
          throw new Error(`Column '${col.name}' cannot be NULL`);
        }
        if (col.primaryKey) {
          this.assertColumnUnique(table, col.name, v, tx.snapshot, oldTuple.ctid);
        }
      }
      for (const idx of tableIndexes) {
        if (idx.def.unique) {
          const val = newData[idx.def.columnName];
          if (val !== null) {
            this.assertColumnUnique(
              table,
              idx.def.columnName,
              val,
              tx.snapshot,
              oldTuple.ctid
            );
          }
        }
      }

      // 1. Mark old version dead in-place with xmax = tx.txId
      const oldPage = this.bufferPool.fetchPage(oldTuple.ctid.pageId, table.schema.name);
      try {
        oldPage.markTupleDead(oldTuple.ctid.slotIndex, tx.txId);
        this.bufferPool.markDirty(oldTuple.ctid.pageId);
        touchedPages.add(oldTuple.ctid.pageId);
      } finally {
        this.bufferPool.unpinPage(oldTuple.ctid.pageId, true);
      }

      // 2. Insert new tuple version with xmin = tx.txId, xmax = null
      const newCtid = this.insertTupleIntoHeap(table, tx.txId, newData);
      touchedPages.add(newCtid.pageId);

      const beforeImage: TupleRecord = {
        ctid: { ...oldTuple.ctid },
        xmin: oldTuple.xmin,
        xmax: oldTuple.xmax,
        data: { ...oldTuple.data },
      };
      const afterImage: TupleRecord = {
        ctid: newCtid,
        xmin: tx.txId,
        xmax: null,
        data: newData,
      };

      const walRec = this.txManager.logUpdate(
        tx.txId,
        table.schema.name,
        oldTuple.ctid,
        newCtid,
        beforeImage,
        afterImage
      );
      this.setPageLsnAndDirty(oldTuple.ctid.pageId, table.schema.name, walRec.lsn);
      this.setPageLsnAndDirty(newCtid.pageId, table.schema.name, walRec.lsn);

      // 3. Update secondary indexes (keep oldCtid in B+Tree for concurrent MVCC snapshots until VACUUM)
      for (const idx of tableIndexes) {
        if (idx.btree) {
          const key = toBTreeKey(newData[idx.def.columnName]);
          if (key !== null) {
            const tr = idx.btree.insert(key, newCtid);
            if (!lastBTreeTrace) lastBTreeTrace = tr;
          }
        } else if (idx.hnsw) {
          const vec = newData[idx.def.columnName];
          if (Array.isArray(vec)) {
            const docId = this.extractDocId(table, newData, newCtid);
            const label = this.extractDocLabel(table, newData, docId);
            idx.hnsw.insert(docId, label, vec, newCtid);
          }
        }
      }

      updatedCount++;
    }

    this.refreshTableRowEstimate(table);
    const childExplain = plan.op.getExplainNode();
    const execUs = Math.round((performance.now() - stmtStart) * 1000);

    return {
      ok: true,
      commandType: 'UPDATE',
      columns: [],
      rows: [],
      rowCount: updatedCount,
      message: `Updated ${updatedCount} row(s) in '${table.schema.name}' (MVCC old versions retained until VACUUM)`,
      explainPlan: {
        operator: 'Update',
        relation: table.schema.name,
        estimatedCost: childExplain.estimatedCost + updatedCount * 1.5,
        actualRows: updatedCount,
        rowsScanned: childExplain.rowsScanned,
        pagesTouched: Math.max(childExplain.pagesTouched, touchedPages.size),
        executionTimeUs: execUs,
        detail: `MVCC mark-dead + new-version append`,
        children: [childExplain],
      },
      btreeTrace: lastBTreeTrace,
      snapshotTxId: tx.txId,
      executionTimeUs: execUs,
    };
  }

  private execDelete(
    stmt: DeleteStmtAst,
    tx: TransactionInfo,
    stmtStart: number
  ): QueryExecutionResult {
    const table = this.catalog.get(stmt.tableName.toLowerCase());
    if (!table) {
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    const alias = (stmt.alias ?? table.schema.name).toLowerCase();
    const cbo = new CostBasedOptimizer(
      this.catalog,
      this.indexes,
      this.bufferPool,
      this.txManager
    );
    const plan = cbo.planSingleTableScan(table, alias, stmt.where, tx.snapshot);

    const matchedRows: EvalRow[] = [];
    plan.op.open();
    try {
      let r = plan.op.next();
      while (r !== null) {
        matchedRows.push(r);
        r = plan.op.next();
      }
    } finally {
      plan.op.close();
    }

    const tableIndexes = this.getTableIndexes(table.schema.name);
    const touchedPages = new Set<number>();
    let deletedCount = 0;

    // Pre-check First-Updater-Wins / First-Committer-Wins conflicts before mutating any row.
    for (const row of matchedRows) {
      if (row.tuple) {
        this.assertNoWriteWriteConflict(table.schema.name, row.tuple, tx);
      }
    }

    for (const row of matchedRows) {
      const tuple = row.tuple;
      if (!tuple) continue;

      const page = this.bufferPool.fetchPage(tuple.ctid.pageId, table.schema.name);
      try {
        page.markTupleDead(tuple.ctid.slotIndex, tx.txId);
        this.bufferPool.markDirty(tuple.ctid.pageId);
        touchedPages.add(tuple.ctid.pageId);
      } finally {
        this.bufferPool.unpinPage(tuple.ctid.pageId, true);
      }

      const walRec = this.txManager.logDelete(
        tx.txId,
        table.schema.name,
        tuple.ctid,
        tuple
      );
      this.setPageLsnAndDirty(tuple.ctid.pageId, table.schema.name, walRec.lsn);

      // Defer HNSW node deletion until tx commits so concurrent snapshots still see it
      for (const idx of tableIndexes) {
        if (idx.hnsw) {
          const docId = this.extractDocId(table, tuple.data, tuple.ctid);
          const list = this.pendingHnswDeletes.get(tx.txId) ?? [];
          list.push({ indexName: idx.def.name, docId });
          this.pendingHnswDeletes.set(tx.txId, list);
        }
      }

      deletedCount++;
    }

    this.refreshTableRowEstimate(table);
    const childExplain = plan.op.getExplainNode();
    const execUs = Math.round((performance.now() - stmtStart) * 1000);

    return {
      ok: true,
      commandType: 'DELETE',
      columns: [],
      rows: [],
      rowCount: deletedCount,
      message: `Marked ${deletedCount} row(s) dead in '${table.schema.name}' (xmax=${tx.txId})`,
      explainPlan: {
        operator: 'Delete',
        relation: table.schema.name,
        estimatedCost: childExplain.estimatedCost + deletedCount * 0.8,
        actualRows: deletedCount,
        rowsScanned: childExplain.rowsScanned,
        pagesTouched: Math.max(childExplain.pagesTouched, touchedPages.size),
        executionTimeUs: execUs,
        detail: `MVCC logical delete (dead tuple retained on page until VACUUM)`,
        children: [childExplain],
      },
      btreeTrace: plan.getBTreeTrace(),
      snapshotTxId: tx.txId,
      executionTimeUs: execUs,
    };
  }

  // --------------------------------------------------------------------------
  // Physical Heap & Index Maintenance Helpers
  // --------------------------------------------------------------------------

  private coerceColumnValue(val: SqlValue, col: ColumnDef): SqlValue {
    if (val === null) return null;

    switch (col.type) {
      case 'INT': {
        if (typeof val === 'number' && Number.isFinite(val)) {
          return Math.trunc(val);
        }
        if (typeof val === 'string' && val.trim() !== '' && !Number.isNaN(Number(val))) {
          return Math.trunc(Number(val));
        }
        throw new Error(`Invalid INT value '${String(val)}' for column '${col.name}'`);
      }
      case 'FLOAT': {
        if (typeof val === 'number' && Number.isFinite(val)) return val;
        if (typeof val === 'string' && val.trim() !== '' && !Number.isNaN(Number(val))) {
          return Number(val);
        }
        throw new Error(`Invalid FLOAT value '${String(val)}' for column '${col.name}'`);
      }
      case 'TEXT': {
        if (Array.isArray(val)) return JSON.stringify(val);
        return String(val);
      }
      case 'BOOLEAN': {
        if (typeof val === 'boolean') return val;
        if (typeof val === 'number') return val !== 0;
        if (typeof val === 'string') {
          const low = val.trim().toLowerCase();
          if (low === 'true' || low === '1' || low === 't') return true;
          if (low === 'false' || low === '0' || low === 'f') return false;
        }
        throw new Error(
          `Invalid BOOLEAN value '${String(val)}' for column '${col.name}'`
        );
      }
      case 'VECTOR': {
        const dim = col.dimensions ?? DEFAULT_VECTOR_DIM;
        if (typeof val === 'string') {
          return Array.from(generateDeterministicEmbedding(val, dim));
        }
        if (Array.isArray(val)) {
          if (val.length !== dim) {
            throw new Error(
              `VECTOR(${dim}) column '${col.name}' expected ${dim} dimensions, received ${val.length}`
            );
          }
          return val.map((n) => {
            const num = Number(n);
            if (!Number.isFinite(num)) {
              throw new Error(`VECTOR column '${col.name}' requires finite numeric components`);
            }
            return num;
          });
        }
        throw new Error(
          `Invalid VECTOR value for column '${col.name}'; expected vector array or text string`
        );
      }
    }
  }

  private insertTupleIntoHeap(
    table: InternalTableEntry,
    xmin: number,
    data: Record<string, SqlValue>
  ): TupleId {
    const record = { xmin, xmax: null, data };

    // Try last heap page first, then earlier pages if space exists
    const pageOrder = [...table.schema.pageIds].reverse();
    for (const pageId of pageOrder) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      let dirty = false;
      try {
        const slotIndex = page.insertTuple(record);
        if (slotIndex !== null) {
          this.bufferPool.markDirty(pageId);
          dirty = true;
          return { pageId, slotIndex };
        }
      } finally {
        this.bufferPool.unpinPage(pageId, dirty);
      }
    }

    // Allocate a new 4KB slotted heap page
    const newPage = this.bufferPool.newPage(PageType.Heap, table.schema.name);
    const newPageId = newPage.getHeader().pageId;
    let dirty = false;
    try {
      this.pageRelations.set(newPageId, table.schema.name);
      table.schema.pageIds.push(newPageId);
      const slotIndex = newPage.insertTuple(record);
      if (slotIndex === null) {
        throw new Error(
          `Tuple for table '${table.schema.name}' exceeds maximum 4KB SlottedPage payload capacity`
        );
      }
      this.bufferPool.markDirty(newPageId);
      dirty = true;
      return { pageId: newPageId, slotIndex };
    } finally {
      this.bufferPool.unpinPage(newPageId, dirty);
    }
  }

  private setPageLsnAndDirty(
    pageId: number,
    relationName: string,
    lsn: number
  ): void {
    const page = this.bufferPool.fetchPage(pageId, relationName);
    try {
      if (page.getHeader().lsn < lsn) {
        this.bufferPool.markDirty(pageId, lsn);
      } else {
        this.bufferPool.markDirty(pageId);
      }
    } finally {
      this.bufferPool.unpinPage(pageId, true);
    }
  }

  private assertColumnUnique(
    table: InternalTableEntry,
    colName: string,
    value: SqlValue,
    snapshot: Snapshot,
    excludeCtid?: TupleId
  ): void {
    if (value === null) return;
    const btKey = toBTreeKey(value);
    const btIdx = this.getTableIndexes(table.schema.name).find(
      (idx) => idx.btree && idx.def.columnName.toLowerCase() === colName.toLowerCase()
    );

    if (btIdx?.btree && btKey !== null) {
      const search = btIdx.btree.searchKey(btKey);
      for (const ctid of search.ctids) {
        if (
          excludeCtid &&
          ctid.pageId === excludeCtid.pageId &&
          ctid.slotIndex === excludeCtid.slotIndex
        ) {
          continue;
        }
        const page = this.bufferPool.fetchPage(ctid.pageId, table.schema.name);
        try {
          const tuple = page.readTuple(ctid.slotIndex);
          if (tuple && this.isTupleLiveOrActiveConflict(tuple, snapshot)) {
            throw new Error(
              `Duplicate key '${String(value)}' violates unique constraint on ${table.schema.name}.${colName}`
            );
          }
        } finally {
          this.bufferPool.unpinPage(ctid.pageId, false);
        }
      }
      return;
    }

    for (const pageId of table.schema.pageIds) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      try {
        for (const tuple of page.getAllTuples(true)) {
          if (
            excludeCtid &&
            tuple.ctid.pageId === excludeCtid.pageId &&
            tuple.ctid.slotIndex === excludeCtid.slotIndex
          ) {
            continue;
          }
          if (!this.isTupleLiveOrActiveConflict(tuple, snapshot)) continue;
          if (compareScalars(tuple.data[colName], value) === 0) {
            throw new Error(
              `Duplicate key '${String(value)}' violates unique constraint on ${table.schema.name}.${colName}`
            );
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }
  }

  private assertNoWriteWriteConflict(
    tableName: string,
    oldTuple: TupleRecord,
    tx: TransactionInfo
  ): void {
    const page = this.bufferPool.fetchPage(oldTuple.ctid.pageId, tableName);
    let latest: TupleRecord | null = null;
    try {
      latest = page.readTuple(oldTuple.ctid.slotIndex);
    } finally {
      this.bufferPool.unpinPage(oldTuple.ctid.pageId, false);
    }
    if (!latest || latest.xmin !== oldTuple.xmin) {
      throw new Error(
        `Serialization failure: tuple (${oldTuple.ctid.pageId}:${oldTuple.ctid.slotIndex}) in '${tableName}' was concurrently modified`
      );
    }
    if (latest.xmax !== null && latest.xmax !== 0 && latest.xmax !== tx.txId) {
      const xmaxState = this.txManager.getTransaction(latest.xmax)?.state ?? 'COMMITTED';
      if (xmaxState === 'ACTIVE' || xmaxState === 'COMMITTED') {
        throw new Error(
          `Serialization failure: could not serialize access due to concurrent update on '${tableName}' (tx #${latest.xmax} ${xmaxState})`
        );
      }
    }
  }

  private isTupleLiveOrActiveConflict(
    tuple: TupleRecord,
    snapshot: Snapshot
  ): boolean {
    if (this.txManager.isTupleVisible(tuple, snapshot)) return true;
    const creatorState =
      tuple.xmin <= 0
        ? 'COMMITTED'
        : this.txManager.getTransaction(tuple.xmin)?.state ?? 'COMMITTED';
    if (creatorState === 'ABORTED') return false;

    if (tuple.xmax !== null && tuple.xmax !== 0) {
      if (tuple.xmax === snapshot.txId) return false;
      const deleterState =
        this.txManager.getTransaction(tuple.xmax)?.state ?? 'COMMITTED';
      if (deleterState === 'COMMITTED') return false;
    }

    // Both ACTIVE uncommitted writes and COMMITTED post-snapshot writes conflict on UNIQUE keys.
    return creatorState === 'ACTIVE' || creatorState === 'COMMITTED';
  }

  private getTableIndexes(tableName: string): InternalIndexEntry[] {
    const low = tableName.toLowerCase();
    const out: InternalIndexEntry[] = [];
    for (const idx of this.indexes.values()) {
      if (idx.def.tableName.toLowerCase() === low) {
        out.push(idx);
      }
    }
    return out;
  }

  private removeTupleFromBTrees(tableName: string, tuple: TupleRecord): void {
    for (const idx of this.getTableIndexes(tableName)) {
      if (!idx.btree) continue;
      const key = toBTreeKey(tuple.data[idx.def.columnName]);
      if (key !== null) {
        idx.btree.deleteKey(key, tuple.ctid);
      }
    }
  }

  private ensureTupleInBTrees(tableName: string, tuple: TupleRecord): void {
    for (const idx of this.getTableIndexes(tableName)) {
      if (!idx.btree) continue;
      const key = toBTreeKey(tuple.data[idx.def.columnName]);
      if (key !== null) {
        idx.btree.insert(key, tuple.ctid);
      }
    }
  }

  private rebuildHnswIndexesForTable(tableName: string): void {
    const table = this.catalog.get(tableName.toLowerCase());
    if (!table) return;
    const hnswIndexes = this.getTableIndexes(tableName).filter((i) => Boolean(i.hnsw));
    if (hnswIndexes.length === 0) return;

    for (const idx of hnswIndexes) {
      idx.hnsw!.clear();
    }

    const committedSnap = this.resolveReadSnapshot();
    for (const pageId of table.schema.pageIds) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      try {
        for (const tuple of page.getAllTuples(true)) {
          if (!this.isLiveCommittedOrSelfTuple(tuple, committedSnap)) continue;
          for (const idx of hnswIndexes) {
            const vec = tuple.data[idx.def.columnName];
            if (Array.isArray(vec)) {
              const docId = this.extractDocId(table, tuple.data, tuple.ctid);
              const label = this.extractDocLabel(table, tuple.data, docId);
              idx.hnsw!.insert(docId, label, vec, tuple.ctid);
            }
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }
  }

  private rebuildAllIndexesFromHeap(): void {
    for (const idx of this.indexes.values()) {
      idx.btree?.clear();
      idx.hnsw?.clear();
    }

    const snap = this.resolveReadSnapshot();
    for (const table of this.catalog.values()) {
      const tableIndexes = this.getTableIndexes(table.schema.name);
      if (tableIndexes.length === 0) continue;

      for (const pageId of table.schema.pageIds) {
        const page = this.bufferPool.fetchPage(pageId, table.schema.name);
        try {
          for (const tuple of page.getAllTuples(true)) {
            if (!this.isLiveCommittedOrSelfTuple(tuple, snap)) continue;
            for (const idx of tableIndexes) {
              if (idx.btree) {
                const key = toBTreeKey(tuple.data[idx.def.columnName]);
                if (key !== null) {
                  idx.btree.insert(key, tuple.ctid);
                }
              } else if (idx.hnsw) {
                const vec = tuple.data[idx.def.columnName];
                if (Array.isArray(vec)) {
                  const docId = this.extractDocId(table, tuple.data, tuple.ctid);
                  const label = this.extractDocLabel(table, tuple.data, docId);
                  idx.hnsw.insert(docId, label, vec, tuple.ctid);
                }
              }
            }
          }
        } finally {
          this.bufferPool.unpinPage(pageId, false);
        }
      }
    }
  }

  private isLiveCommittedOrSelfTuple(
    tuple: TupleRecord,
    committedSnap: Snapshot
  ): boolean {
    if (this.txManager.isTupleVisible(tuple, committedSnap)) return true;
    // Also retain active uncommitted tuples not yet rolled back (before crash recovery)
    const creatorState =
      tuple.xmin <= 0
        ? 'COMMITTED'
        : this.txManager.getTransaction(tuple.xmin)?.state;
    if (creatorState === 'ACTIVE' && (tuple.xmax === null || tuple.xmax === 0)) {
      return true;
    }
    return false;
  }

  private refreshTableRowEstimate(table: InternalTableEntry): void {
    const snap = this.resolveReadSnapshot();
    let count = 0;
    for (const pageId of table.schema.pageIds) {
      const page = this.bufferPool.fetchPage(pageId, table.schema.name);
      try {
        for (const tuple of page.getAllTuples(true)) {
          if (this.txManager.isTupleVisible(tuple, snap)) {
            count++;
          }
        }
      } finally {
        this.bufferPool.unpinPage(pageId, false);
      }
    }
    table.schema.rowCountEstimate = count;
  }

  private extractDocId(
    table: InternalTableEntry,
    data: Record<string, SqlValue>,
    ctid: TupleId
  ): number | string {
    if (table.schema.primaryKey) {
      const pk = data[table.schema.primaryKey];
      if (typeof pk === 'number' || typeof pk === 'string') return pk;
    }
    if (typeof data.id === 'number' || typeof data.id === 'string') {
      return data.id;
    }
    return `${ctid.pageId}:${ctid.slotIndex}`;
  }

  private extractDocLabel(
    table: InternalTableEntry,
    data: Record<string, SqlValue>,
    docId: number | string
  ): string {
    for (const col of table.schema.columns) {
      if (col.type === 'TEXT') {
        const v = data[col.name];
        if (typeof v === 'string' && v.trim().length > 0) {
          return v;
        }
      }
    }
    return `Doc #${String(docId)}`;
  }
}

function mergeInsertBTreeTrace(
  prev: BTreeTraversalTrace | undefined,
  next: BTreeTraversalTrace
): BTreeTraversalTrace {
  if (!prev) return next;
  const splitEvents = [...prev.splitEvents, ...next.splitEvents];
  const matchedTupleIds = [
    ...(prev.matchedTupleIds ?? []),
    ...(next.matchedTupleIds ?? []),
  ];
  const visitedSet = new Set([...prev.visitedNodeIds, ...next.visitedNodeIds]);
  // Preserve path edges from whichever trace triggered splits (or latest if none)
  const useNextPath = next.splitEvents.length > 0 || prev.splitEvents.length === 0;
  return {
    operation: 'insert',
    targetKey: useNextPath ? next.targetKey : prev.targetKey,
    visitedNodeIds: Array.from(visitedSet),
    pathEdges: useNextPath ? next.pathEdges : prev.pathEdges,
    splitEvents,
    matchedTupleIds,
    snapshotAfter: next.snapshotAfter,
  };
}
