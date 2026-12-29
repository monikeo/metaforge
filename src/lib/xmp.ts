/*
 * A small XMP reader. It walks the XML once from start to end, so the time it needs grows with the size of the packet and
 * not with how the tags are nested or left open. It works in workers, where browsers offer no DOMParser.
 *
 * Properties are grouped by namespace prefix, as `{ dc: { title: … }, photoshop: { City: … } }`. Lists become arrays (a
 * list with one item becomes that item), and language alternatives become `{ lang, value }`.
 */

export type XmpValue = string | { [key: string]: XmpValue } | XmpValue[];
export type XmpNamespaces = Record<string, Record<string, XmpValue>>;

const MAX_DEPTH = 64, MAX_NODES = 200000;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export const decodeXml = (text: string) => text.includes('&') ? text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|amp|quot|apos));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
  if (name) return ENTITIES[name.toLowerCase()];
  const code = decimal ? Number(decimal) : parseInt(hex!, 16);
  try { return String.fromCodePoint(code); } catch { return whole; }
}) : text;

interface Node { name: string; attributes: [string, string][]; children: Node[]; text: string }
const node = (name: string, attributes: [string, string][] = []): Node => ({ name, attributes, children: [], text: '' });
const SPACE = /\s/, UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

/** Attributes of one tag. `source` is the text between the tag name and the closing bracket. */
function readAttributes(source: string): [string, string][] {
  const attributes: [string, string][] = [];
  for (let at = 0; at < source.length;) {
    while (at < source.length && SPACE.test(source[at])) at++;
    const equals = source.indexOf('=', at);
    if (equals < 0) break;
    const name = source.slice(at, equals).trim();
    let open = equals + 1;
    while (open < source.length && SPACE.test(source[open])) open++;
    const quote = source[open];
    if (quote !== '"' && quote !== "'") break;
    const close = source.indexOf(quote, open + 1);
    if (close < 0) break;
    if (name) attributes.push([name, decodeXml(source.slice(open + 1, close))]);
    at = close + 1;
  }
  return attributes;
}
/** Position of the bracket that closes a tag, ignoring brackets inside quoted values. */
function tagEnd(xml: string, from: number): number {
  let quote = '';
  for (let at = from; at < xml.length; at++) {
    const character = xml[at];
    if (quote) { if (character === quote) quote = ''; } else if (character === '"' || character === "'") quote = character;
    else if (character === '>') return at;
  }
  return -1;
}

function parseTree(xml: string): Node {
  const root = node(''), stack = [root];
  let nodes = 0;
  for (let at = xml.indexOf('<'); at >= 0;) {
    if (xml.startsWith('<!--', at)) { const end = xml.indexOf('-->', at + 4); if (end < 0) break; at = xml.indexOf('<', end + 3); continue; }
    if (xml.startsWith('<![CDATA[', at)) {
      const end = xml.indexOf(']]>', at + 9);
      if (end < 0) break;
      stack[stack.length - 1].text += xml.slice(at + 9, end);
      at = xml.indexOf('<', end + 3); continue;
    }
    const end = tagEnd(xml, at + 1);
    if (end < 0) break;
    const next = xml.indexOf('<', end + 1), following = xml.slice(end + 1, next < 0 ? xml.length : next);
    if (xml[at + 1] === '/') {
      const name = xml.slice(at + 2, end).trim();
      // A stray closing tag is ignored; a missing one closes with its parent.
      let match = stack.length - 1;
      while (match > 0 && stack[match].name !== name) match--;
      if (match > 0) stack.length = match;
    } else if (xml[at + 1] !== '?' && xml[at + 1] !== '!') {
      if (++nodes > MAX_NODES) throw new Error('The XMP packet has too many elements.');
      const closed = xml[end - 1] === '/', body = xml.slice(at + 1, closed ? end - 1 : end), split = body.search(SPACE);
      const element = node(split < 0 ? body : body.slice(0, split), split < 0 ? [] : readAttributes(body.slice(split)));
      stack[stack.length - 1].children.push(element);
      if (!closed) { if (stack.length >= MAX_DEPTH) throw new Error('The XMP packet is nested too deeply.'); stack.push(element); }
    }
    if (following) stack[stack.length - 1].text += decodeXml(following);
    at = next;
  }
  return root;
}

const localName = (name: string) => name.slice(name.indexOf(':') + 1);
const isProperty = (name: string) => name.includes(':') && !name.startsWith('xmlns:') && !name.startsWith('rdf:') && !name.startsWith('xml:');
const LISTS = new Set(['rdf:Seq', 'rdf:Bag', 'rdf:Alt']);

function toValue(element: Node): XmpValue | undefined {
  const list = element.children.find((child) => LISTS.has(child.name));
  if (list) {
    const items = list.children.map(toValue).filter((item): item is XmpValue => item !== undefined);
    return items.length === 1 ? items[0] : items.length ? items : undefined;
  }
  const attributes = element.attributes.filter(([name]) => isProperty(name));
  const nested = element.children.flatMap((child) => child.name === 'rdf:Description' ? [...child.attributes.filter(([name]) => isProperty(name)), ...child.children] : [child]);
  if (attributes.length || nested.length) {
    const output: Record<string, XmpValue> = {};
    for (const property of [...attributes, ...nested]) {
      const [name, value] = Array.isArray(property) ? property : [property.name, toValue(property)];
      if (value !== undefined && value !== '' && !UNSAFE.has(localName(name))) output[localName(name)] = value;
    }
    return Object.keys(output).length ? output : undefined;
  }
  const text = element.text.trim() || element.attributes.find(([name]) => name === 'rdf:resource')?.[1] || '';
  const lang = element.attributes.find(([name]) => name === 'xml:lang')?.[1];
  if (!text) return undefined;
  return lang ? { lang, value: text } : text;
}

/** Parses an XMP packet. Throws when the packet is nested too deeply or has too many elements to be ordinary metadata. */
export function parseXmp(xml: string): XmpNamespaces {
  // Prefixes and names come from the file. Without a prototype, "valueOf" is as unknown as any other name.
  const output: XmpNamespaces = Object.create(null);
  const assign = (name: string, value: XmpValue | undefined) => {
    const prefix = name.slice(0, name.indexOf(':')), key = localName(name);
    if (value === undefined || value === '' || !isProperty(name) || UNSAFE.has(prefix) || UNSAFE.has(key)) return;
    const group = output[prefix] ??= Object.create(null) as Record<string, XmpValue>;
    if (!(key in group)) group[key] = value;
  };
  const visit = (element: Node) => {
    if (element.name !== 'rdf:Description') { element.children.forEach(visit); return; }
    for (const [name, value] of element.attributes) assign(name, value);
    for (const child of element.children) assign(child.name, toValue(child));
  };
  visit(parseTree(xml));
  return output;
}
