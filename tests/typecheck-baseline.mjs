import ts from 'typescript';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
const configPath=ts.findConfigFile(process.cwd(),ts.sys.fileExists,'tsconfig.json');
const parsed=ts.parseJsonConfigFileContent(ts.readConfigFile(configPath,ts.sys.readFile).config,ts.sys,process.cwd());
const file=path.resolve('server/articleRouter.ts');
const original=execFileSync('git',['show','HEAD:server/articleRouter.ts'],{encoding:'utf8'});
function diagnose(baseline) {
 const host=ts.createCompilerHost(parsed.options);const read=host.readFile;
 if(baseline) host.readFile=name=>path.resolve(name)===file?original:read(name);
 const program=ts.createProgram(parsed.fileNames, {...parsed.options,noEmit:true},host);
 return ts.getPreEmitDiagnostics(program).map(d=>`${path.relative(process.cwd(),d.file?.fileName||'')}|${d.code}|${ts.flattenDiagnosticMessageText(d.messageText,' ')}`).sort();
}
const baseline=diagnose(true),current=diagnose(false);console.log(JSON.stringify({baseline,current,new_errors:current.filter(d=>!baseline.includes(d))},null,2));
if(current.some(d=>!baseline.includes(d))) process.exitCode=1;
