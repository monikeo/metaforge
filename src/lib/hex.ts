/** Hex dump of the start of a file, 16 bytes per line: offset, two groups of eight bytes, and the printable characters. */
export async function generateHexSample(blob: Blob, length = 4096): Promise<string> {
  const bytes = new Uint8Array(await blob.slice(0, length).arrayBuffer()), lines: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const row = bytes.subarray(offset, offset + 16);
    const hex = Array.from({ length: 16 }, (_, index) => index < row.length ? row[index].toString(16).padStart(2, '0').toUpperCase() : '  ');
    const text = Array.from(row, (byte) => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.').join('');
    lines.push(`${offset.toString(16).padStart(6, '0').toUpperCase()}  ${hex.slice(0, 8).join(' ')}  ${hex.slice(8).join(' ')}  |${text}|\n`);
  }
  return lines.join('');
}
