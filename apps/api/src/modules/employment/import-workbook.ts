import { clean, type StatSheet } from '../analytics/stat-xlsx.js';
import { zipFiles } from '../qualification/chart-files.js';

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

function sheetName(name: string, used: Set<string>) {
  const base =
    clean(name)
      .replace(/[\\/:?*[\]\r\n\t]/g, '')
      .trim()
      .replace(/^'+|'+$/g, '') || 'Sheet';
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : '-' + index;
    const short = base
      .slice(0, 31 - suffix.length)
      .replace(/[\uD800-\uDBFF]$/, '')
      .replace(/'+$/, '');
    const title = short + suffix;
    if (title.toUpperCase() === 'HISTORY' || used.has(title.toUpperCase())) continue;
    used.add(title.toUpperCase());
    return title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  }
}

// §7.6：工作簿、关系和内容类型共用同一编号。zipFiles 按所有条目压缩前的总字节数限流。
export function importWorkbook(sheets: Map<string, StatSheet>) {
  const used = new Set<string>();
  const entries = new Map<string, string>();
  let types = `<Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>`;
  let names = '';
  let links = '';
  for (const [name, sheet] of sheets) {
    const id = used.size + 1;
    const path = `worksheets/sheet${id}.xml`;
    types += `<Override PartName="/xl/${path}" ContentType="${mime}.worksheet+xml"/>`;
    names += `<sheet name="${sheetName(name, used)}" sheetId="${id}" r:id="rId${id}"/>`;
    links += `<Relationship Id="rId${id}" Type="${rel}/worksheet" Target="${path}"/>`;
    entries.set('xl/' + path, sheet.xml());
  }
  entries.set(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>${types}</Types>`,
  );
  entries.set(
    '_rels/.rels',
    `<Relationships xmlns="${pkg}"><Relationship Id="rId1"
    Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  entries.set('xl/workbook.xml', `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>${names}</sheets></workbook>`);
  entries.set('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${pkg}">${links}</Relationships>`);
  return zipFiles([...entries].map(([name, data]) => ({ name, data: Buffer.from(data) })));
}
