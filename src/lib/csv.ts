/** Characters that make a spreadsheet read a cell as a formula, including the full-width forms that Excel accepts. */
const FORMULA_START = /^[\s\u00a0]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
/**
 * One CSV cell. Text that a spreadsheet would run as a formula gets a leading apostrophe. The same applies after a
 * semicolon: many European versions of Excel split cells there, even inside quotes that start mid-cell.
 */
export function csvCell(value: unknown): string {
  let text = Array.isArray(value) ? value.map((item) => String(item)).join('; ') : value === undefined || value === null ? '' : String(value);
  if (typeof value !== 'number') {
    if (FORMULA_START.test(text)) text = `'${text}`;
    text = text.replace(/;(\s*)(?=[=+@\uFF1D\uFF0B\uFF20]|-[^\s])/g, ";$1'");
  }
  return /[",;\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
