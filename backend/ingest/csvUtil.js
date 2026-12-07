const fs = require('node:fs');
const path = require('node:path');

// Small plain-CSV helpers for the archive's own source-of-truth files
// (catalog.csv, labels.csv, tb_changes.csv). Plain, uncompressed and
// header-first so they stay readable with a text editor; see CONTEXT.md.

function escapeCsv(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// Minimal RFC 4180 line parser (fields never contain raw newlines here --
// every writer below escapes them).
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

function toLine(columns, row) {
  return columns.map((column) => escapeCsv(row[column])).join(',');
}

// Reads a header-first CSV into an array of plain objects keyed by the
// header's column names. Returns [] if the file doesn't exist.
function readCsv(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter(Boolean);
  if (lines.length === 0) return [];
  const columns = parseCsvLine(lines[0]);
  return lines.slice(1).map((line) => {
    const fields = parseCsvLine(line);
    const row = {};
    columns.forEach((column, i) => {
      row[column] = fields[i] ?? '';
    });
    return row;
  });
}

// Writes <filePath>.tmp, checks it reads back with the same row count and
// fsyncs it. Returns the .tmp path; the caller renames it into place.
function writeCsvTmp(filePath, columns, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = [columns.join(','), ...rows.map((row) => toLine(columns, row))].join('\n');
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${content}\n`, 'utf8');
  const readBack = readCsv(tmpPath);
  if (readBack.length !== rows.length) {
    throw new Error(
      `${tmpPath} did not round-trip: wrote ${rows.length} rows, read ${readBack.length}`,
    );
  }
  const fd = fs.openSync(tmpPath, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmpPath;
}

// Replaces a CSV file atomically: writeCsvTmp, then rename into place.
function writeCsvAtomic(filePath, columns, rows) {
  fs.renameSync(writeCsvTmp(filePath, columns, rows), filePath);
}

// Appends rows to an append-only CSV (creating it with a header first if
// needed) and fsyncs, so a row that returned is durably on disk.
function appendCsvRows(filePath, columns, rows) {
  if (rows.length === 0) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const exists = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
  const lines = rows.map((row) => toLine(columns, row)).join('\n');
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, `${exists ? '' : `${columns.join(',')}\n`}${lines}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  escapeCsv, parseCsvLine, readCsv, writeCsvTmp, writeCsvAtomic, appendCsvRows,
};
