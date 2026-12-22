import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { environment } from '../bench/workspace.mjs';
import { HOSTS } from '../bench/profile.mjs';
import { CURRENT_CLI_PINS } from './acceptance/install-bench-clis.mjs';
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function temporary(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench test é '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
export const FAKE_VERSIONS = Object.freeze(Object.fromEntries(HOSTS.map(host => [host, CURRENT_CLI_PINS[host]])));
export function profile(root, executable = process.execPath) {
  return {
    version: 1,
    stateDirectory: path.join(root, 'state'),
    evidenceDirectory: path.join(root, 'evidence'),
    taskStore: path.join(root, 'trusted tasks'),
    archive: path.join(root, 'product.tgz'),
    hosts: { codex: { executable, expectedVersion: FAKE_VERSIONS.codex, route: 'approved' } },
    routes: {
      approved: {
        baseURL: 'http://127.0.0.1:1/v1',
        protocol: 'responses',
        model: 'fixture-model',
        resolvedModel: 'fixture-model',
        modelsDev: { provider: 'example', model: 'fixture-model' },
        credential: { env: 'BENCH_TEST_UPSTREAM_KEY' },
        upstreamRetries: 'none',
        accountSwitching: 'disabled',
        estimatedUSD: null
      }
    },
    limits: {
      requestsPerCell: 4,
      maxOutputTokens: 128,
      cellWallMs: 3000,
      matrixWallMs: 30000,
      streamWallMs: 2000,
      maxResponseBytes: 131072,
      maxRequestBytes: 131072,
      children: 1,
      retries: 0,
      concurrency: 1
    },
    isolation: { mode: 'environment', acknowledgeUnconfined: true },
    cleanup: { retainWorkspace: false }
  };
}
export function tar(files) {
  const parts = [];
  for (const [name, content, type = '0'] of files) {
    const data = Buffer.from(content),
      h = Buffer.alloc(512);
    h.write(name);
    h.write('0000600\0', 100);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write(type, 156);
    h.write('ustar\0', 257);
    h.fill(32, 148, 156);
    h.write(
      [...h]
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, '0') + '\0 ',
      148
    );
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}
export function fakeArchive(file) {
  const bin = `import fs from 'node:fs';import path from 'node:path';const args=process.argv.slice(2),verb=args[0],host=args[args.indexOf('--host')+1];const root=process.env.HURRYUP_HOME;fs.mkdirSync(root,{recursive:true});const mark=path.join(root,'fixture-installed');if(verb==='install')fs.writeFileSync(mark,'fixture');if(verb==='uninstall')fs.rmSync(mark,{force:true});console.log(JSON.stringify({version:1,ok:true,results:[{host,registered:fs.existsSync(mark),loaded:false,nativeVerified:false,capabilities:{},conflicts:[],actions:[]}]}));`;
  fs.writeFileSync(
    file,
    tar([
      ['package/package.json', '{"name":"fixture-only","version":"0.0.0","type":"module"}'],
      ['package/bin/hurry-up.mjs', bin],
      ['package/installer/cli.mjs', 'export {};'],
      ['package/bench/native.mjs', 'export {};']
    ])
  );
}
export function fakeExecutable(root, host = 'codex') {
  const file = path.join(root, host + '-fixture.mjs');
  // acceptance-resume replaces the codex:'version' entry to test drift behind a byte-identical launcher.
  const versions = Object.entries(FAKE_VERSIONS)
    .map(([name, version]) => `${name}:'${version}'`)
    .join(',');
  const src = `#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';
const host=${JSON.stringify(host)};const versions={${versions}};
if(process.argv.includes('--version')){console.log(versions[host]);process.exit(0);}
if(process.argv.includes('--help')){console.log('Fixture command help; no native certification.');process.exit(0);}
let prompt='';for await(const chunk of process.stdin)prompt+=chunk;
let base,protocol;const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
if(host==='codex'){const text=fs.readFileSync(path.join(process.env.CODEX_HOME,'config.toml'),'utf8');base=JSON.parse(text.match(/base_url = (.+)/)[1]);protocol='responses';}
if(host==='claude'){base=process.env.ANTHROPIC_BASE_URL+'/v1';protocol='messages';}
if(host==='opencode'){base=read(path.join(process.env.OPENCODE_CONFIG_DIR,'opencode.json')).provider.bench.options.baseURL;protocol='chat/completions';}
if(host==='pi'){base=read(path.join(process.env.PI_CODING_AGENT_DIR,'models.json')).providers.bench.baseUrl;protocol='chat/completions';}
if(host==='grok'){base=JSON.parse(fs.readFileSync(path.join(process.env.GROK_HOME,'config.toml'),'utf8').match(/base_url = (.+)/)[1]);protocol='chat/completions';}
const res=await fetch(base+'/'+protocol,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+process.env.HURRYUP_BENCH_LOCAL_KEY},body:JSON.stringify({model:'fixture-model',input:prompt,messages:[{role:'user',content:prompt||process.argv.at(-1)}],stream:true})});
if(!res.ok)process.exit(1);await res.text();
fs.writeFileSync('ranges.mjs','export function mergeRanges(rs){const out=[];for(const r of rs.map(x=>[...x]).sort((a,b)=>a[0]-b[0])){if(out.length&&r[0]<=out.at(-1)[1])out.at(-1)[1]=Math.max(out.at(-1)[1],r[1]);else out.push(r);}return out;}');
console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-only'}));
`;
  fs.writeFileSync(file, src, { mode: 0o700 });
  return file;
}
// Tests must never resolve real CLIs from PATH: doctor/plan inspect every host, so fake the unconfigured ones.
export function fakeAllHosts(root, p, route = Object.keys(p.routes)[0]) {
  for (const host of Object.keys(FAKE_VERSIONS))
    p.hosts[host] ??= { executable: fakeExecutable(root, host), expectedVersion: FAKE_VERSIONS[host], route };
  return p;
}
export function fakeDocker(root, env, result) {
  const bin = path.join(root, 'bin'),
    state = path.join(root, 'docker-state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'result.json'), JSON.stringify(result));
  const entry = path.join(bin, 'docker.mjs');
  fs.writeFileSync(
    entry,
    `#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';
const state=${JSON.stringify(state)},args=process.argv.slice(2),cmd=args[0],metaFile=path.join(state,'container.json');
fs.appendFileSync(path.join(state,'commands.jsonl'),JSON.stringify(args)+'\\n');
if(cmd==='create'){
 const owner=args.find(x=>x.startsWith('hurry-up.bench.owner='));
 fs.writeFileSync(metaFile,JSON.stringify({Id:'c'.repeat(64),Image:args.at(-3),Config:{Labels:{'hurry-up.bench.owner':owner.split('=')[1]}}}));
 console.log('c'.repeat(64));
}else if(cmd==='cp'){
 fs.copyFileSync(args[1],path.join(state,path.basename(args[1])));
}else if(cmd==='start'){
 const r=JSON.parse(fs.readFileSync(path.join(state,'result.json')));process.stdout.write(r.stdout);process.stderr.write(r.stderr??'');process.exitCode=r.code;
}else if(cmd==='inspect'){
 if(fs.existsSync(metaFile))console.log(JSON.stringify([JSON.parse(fs.readFileSync(metaFile))]));else{process.stderr.write('No such object');process.exitCode=1;}
}else if(cmd==='rm'){
 const m=JSON.parse(fs.readFileSync(metaFile));if(args[2]!==m.Id)throw Error('wrong removal identity');fs.unlinkSync(metaFile);
}else throw Error('Unexpected Docker operation '+cmd);
`,
    { mode: 0o700 }
  );
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'docker.cmd'), `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`);
  else fs.symlinkSync(entry, path.join(bin, 'docker'));
  env.PATH = bin + path.delimiter + env.PATH;
  return state;
}

export { environment };
