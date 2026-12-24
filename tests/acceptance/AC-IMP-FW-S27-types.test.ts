import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// 只替换内存中的生产源码，真实写入端所用联合扩展、映射不变时须在映射处报错。
it('S-27 原因码与门禁来源的生产类型分别注入未登记值，穷尽检查必须拒绝', () => {
  const file = resolve('apps/api/src/modules/employment/import-reasons.ts');
  const source = readFileSync(file, 'utf8');
  function errors(text: string) {
    const options = { target: ts.ScriptTarget.ES2023, types: [], strict: true, skipLibCheck: true, noEmit: true };
    const host = ts.createCompilerHost(options);
    const read = host.readFile;
    host.readFile = (name) => (name === file ? text : read(name));
    const program = ts.createProgram([file], options, host);
    return program.getSemanticDiagnostics().map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
  }
  expect(errors(source)).toEqual([]);
  for (const name of ['ImportReason', 'GateSource']) {
    const mutant = source.replace('type ' + name + ' =', 'type ' + name + " = 'UNREGISTERED_S27' |");
    expect(errors(mutant)).toEqual(
      expect.arrayContaining([expect.stringMatching(/Property 'UNREGISTERED_S27' is missing/)]),
    );
  }
});
