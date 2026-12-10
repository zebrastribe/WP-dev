import { closeSync, openSync, readSync, statSync } from "node:fs";

const MIN_SQL_DUMP_BYTES = 128;
/** Head window for CREATE/INSERT checks — stays well under V8 string limits. */
const HEAD_BYTES = 8 * 1024 * 1024;
/** Tail window for `-- Dump completed on` footer. */
const TAIL_BYTES = 64 * 1024;

function readFileSlice(filePath: string, start: number, length: number): string {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Validate a WordPress / mysqldump-style SQL export before import. */
export function assertValidSqlDump(content: string, label = "SQL dump"): void {
  if (content.length < MIN_SQL_DUMP_BYTES) {
    throw new Error(`${label} is too small (${content.length} bytes).`);
  }
  const hasHeader = /(?:^|\n)-- (?:MySQL|MariaDB) dump/i.test(content);
  const hasCreate = /CREATE TABLE/i.test(content);
  const hasData = /INSERT INTO|LOCK TABLES/i.test(content);
  // mysqldump / MariaDB finish with this line — truncated mid-import dumps lack it.
  const hasCompletedFooter = /(?:^|\n)-- Dump completed on /i.test(content);
  if (!hasCreate) {
    throw new Error(`${label} is missing CREATE TABLE statements.`);
  }
  if (!hasData) {
    throw new Error(`${label} is missing table data (INSERT INTO / LOCK TABLES).`);
  }
  if (!hasHeader && content.length < 512) {
    throw new Error(`${label} does not look like a mysqldump export.`);
  }
  if (!hasCompletedFooter) {
    throw new Error(
      `${label} is missing the dump-completed footer (file may be truncated or incomplete).`,
    );
  }
}

/**
 * Validate a dump on disk without loading the whole file into a UTF-8 string
 * (V8 throws ERR_STRING_TOO_LONG around ~512 MiB).
 */
export function assertValidSqlDumpFile(filePath: string, label = "SQL dump"): void {
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.size < MIN_SQL_DUMP_BYTES) {
    throw new Error(`${label} file is missing or too small: ${filePath}`);
  }
  const headLen = Math.min(stat.size, HEAD_BYTES);
  const head = readFileSlice(filePath, 0, headLen);
  const tailLen = Math.min(stat.size, TAIL_BYTES);
  const tailStart = Math.max(0, stat.size - tailLen);
  const tail = tailStart === 0 && tailLen === headLen ? head : readFileSlice(filePath, tailStart, tailLen);

  const hasHeader = /(?:^|\n)-- (?:MySQL|MariaDB) dump/i.test(head);
  const hasCreate = /CREATE TABLE/i.test(head);
  const hasData = /INSERT INTO|LOCK TABLES/i.test(head);
  const hasCompletedFooter = /(?:^|\n)-- Dump completed on /i.test(tail);

  if (!hasCreate) {
    throw new Error(`${label} is missing CREATE TABLE statements.`);
  }
  if (!hasData) {
    throw new Error(`${label} is missing table data (INSERT INTO / LOCK TABLES).`);
  }
  if (!hasHeader && stat.size < 512) {
    throw new Error(`${label} does not look like a mysqldump export.`);
  }
  if (!hasCompletedFooter) {
    throw new Error(
      `${label} is missing the dump-completed footer (file may be truncated or incomplete).`,
    );
  }
}
