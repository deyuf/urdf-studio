// Node-side CoreIo implementation. Side-effect import: requiring this module
// installs the implementation so subsequent core/* usage works.
import { promises as fs, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { DOMParser as XmldomParser, XMLSerializer as XmldomSerializer } from '@xmldom/xmldom';
import { setCoreIo, type CoreIo } from './io';

/**
 * Strict XML parsing on @xmldom/xmldom, behaving like a browser's DOMParser:
 * malformed input yields a document whose root is <parsererror> instead of a
 * best-effort repair. xmldom reports some malformations (a mismatched end
 * tag, an unquoted attribute) only as warnings, so every message counts.
 * Well-formed files produce none.
 */
class StrictXmlParser {
  parseFromString(text: string, mimeType: string): Document {
    const problems: string[] = [];
    const record = (message: string) => problems.push(describeXmldomProblem(String(message)));
    const doc = new XmldomParser({
      locator: {},
      errorHandler: { warning: record, error: record, fatalError: record }
    }).parseFromString(text, mimeType) as unknown as Document;
    if (problems.length === 0) {
      return doc;
    }
    return new XmldomParser().parseFromString(
      `<parsererror>${escapeXml(problems[0] || 'not well-formed')}</parsererror>`,
      'text/xml'
    ) as unknown as Document;
  }
}

// xmldom reports a mismatched or missing close tag as "unclosed xml
// attribute", which sends users looking at the wrong thing. Reword it and
// keep the location xmldom gives (the start of the element it was reading).
function describeXmldomProblem(raw: string): string {
  const lines = raw.replace(/^\[xmldom \w+\]\s*/, '').split('\n');
  let message = lines[0].trim();
  if (message === 'unclosed xml attribute') {
    message = 'mismatched or unclosed tag';
  }
  const where = /@#\[line:(\d+),col:(\d+)\]/.exec(raw);
  return where ? `${where[1]}:${where[2]}: ${message}` : message;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const nodeCoreIo: CoreIo = {
  readText: filePath => fs.readFile(filePath, 'utf8'),
  readTextSync: filePath => readFileSync(filePath, 'utf8'),
  existsSync,
  readdir: async dirPath => {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() }));
  },
  dirname: path.dirname,
  basename: path.basename,
  extname: path.extname,
  resolve: path.resolve,
  join: path.join,
  isAbsolute: path.isAbsolute,
  sep: path.sep,
  DOMParser: StrictXmlParser as unknown as { new (): DOMParser },
  XMLSerializer: XmldomSerializer as unknown as { new (): XMLSerializer }
};

setCoreIo(nodeCoreIo);
