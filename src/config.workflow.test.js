import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from './config.js';
import { parseCliArgs, runBootstrap } from './node.js';

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'config workflow-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  for (const dir of ['src','config','node_modules/ws','public/vendor','docs','share']) mkdirSync(join(cwd, dir), {recursive:true});
  for (const file of ['start.sh','make-share.command','src/config.js','config/nodes.min.json','config/nodes.example.json']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  }
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  const read = file => readFileSync(join(cwd, file), 'utf8');
  const run = (cmd, ...args) => execFileSync(cmd, args, {cwd, input:cmd === 'bash' || cmd === '/bin/bash' ? '\n' : undefined, encoding:'utf8', timeout:10000,
    env:{PATH:`${dirname(process.execPath)}:/usr/bin:/bin`, HOME:cwd, TMPDIR:cwd}});
  write('package.json', '{"type":"module"}');
  write('config/nodes.json', '{"secret":"local-only"}');
  return {cwd, write, read, run};
}

test('both templates opt into offline mock feeds without credentials', t => {
  const {read} = sandbox(t);
  for (const name of ['min','example']) {
    const cfg = JSON.parse(read(`config/nodes.${name}.json`));
    assert.deepEqual(cfg.feed, {gateway:true, mockSources:true});
    assert.equal(cfg.crypto, undefined);
  }
});

test('bootstrap writes only user settings and generated topology to the selected file', async t => {
  const {cwd,write,read} = sandbox(t);
  write('custom.json', '{"feed":{"gateway":false}}');
  const path = join(cwd,'custom.json');
  const cfg = loadConfig(path);
  const self = await runBootstrap(cfg, path);
  assert.deepEqual(JSON.parse(read('custom.json')), {self,peers:[],feed:{gateway:false}});
  assert.equal(read('config/nodes.json'), '{"secret":"local-only"}');
});

for (const bootstrap of [true,false]) test(`start forwards custom config, bootstrap=${bootstrap}`, t => {
  const {cwd,write,read,run} = sandbox(t);
  const file = 'my nodes.json';
  const cfg = JSON.parse(read(`config/nodes.${bootstrap ? 'min' : 'example'}.json`));
  if (!bootstrap) cfg.peers.push({id:'remote',host:'192.0.2.1',port:3002});
  write(file, JSON.stringify(cfg));
  write('nick', 'tester\n');
  write('start.sh', read('start.sh').replaceAll('/dev/tty','nick'));
  write('src/node.js', `import {appendFileSync,writeFileSync} from 'node:fs';
    appendFileSync('args', JSON.stringify(process.argv.slice(2))+'\\n');
    if (${bootstrap}) writeFileSync('my nodes.json', JSON.stringify({self:{id:'auto',host:'127.0.0.1',port:3000}}));`);
  run('bash','start.sh',file);
  const calls = read('args').trim().split('\n').map(line => parseCliArgs(JSON.parse(line)));
  assert.deepEqual(calls.map(c => c.id).sort(), bootstrap ? [''] : ['c-3000','c-3001']);
  for (const c of calls) {
    assert.equal(c.config, file);
    const selected = loadConfig(join(cwd,c.config), c.id);
    if (bootstrap) assert.ok(selected._bootstrap);
    else {
      assert.equal(selected.self.id,c.id);
      assert.equal(selected.self.port,c.port);
      assert.deepEqual(selected.peers.map(p => p.id).sort(), ['c-3000','c-3001','remote'].filter(id => id !== c.id));
    }
  }
});

test('later node failure stops and reaps the running first node', t => {
  const {write,read,run} = sandbox(t);
  write('nick', 'tester\n');
  write('start.sh', read('start.sh').replaceAll('/dev/tty','nick'));
  write('src/node.js', `import {existsSync,writeFileSync} from 'node:fs';
    if (process.argv.includes('c-3000')) {
      process.on('SIGTERM', () => { writeFileSync('stopped','yes'); process.exit(0); });
      writeFileSync('ready', String(process.pid));
      setTimeout(() => process.exit(91), 3000);
    } else {
      setInterval(() => { if (existsSync('ready')) process.exit(23); }, 10);
      setTimeout(() => process.exit(92), 3000);
    }`);
  assert.throws(() => run('/bin/bash','start.sh','config/nodes.example.json'), {status:23});
  assert.equal(read('stopped'),'yes');
  assert.throws(() => process.kill(Number(read('ready')), 0), {code:'ESRCH'});
});

test('zip ships a runnable root script and matching build but no local config or nested zip', t => {
  const {cwd,run,read,write} = sandbox(t);
  for (const file of ['public/x.html','public/x.css','public/x.js','README.md','package-lock.json']) write(file,'');
  write('share/version.json','{"build":7}');
  write('share/previous.zip','not for distribution');
  run('bash','make-share.command');
  const v = JSON.parse(read('share/version.json'));
  assert.equal(v.build,8);
  const unpack = file => run('unzip','-p','share/'+v.zip,file);
  assert.equal(unpack('config/nodes.json'),read('config/nodes.min.json'));
  assert.deepEqual(JSON.parse(unpack('share/version.json')), {...v,zip:''});
  assert.equal(unpack('make-share.command'),read('make-share.command'));
  assert.doesNotMatch(run('unzip','-Z1','share/'+v.zip), /\.zip$/im);
  run('unzip','-q','share/'+v.zip,'-d','recipient');
  run('/bin/bash',join(cwd,'recipient','make-share.command'));
  const next = JSON.parse(read('recipient/share/version.json'));
  assert.equal(next.build,9);
  const archive = 'recipient/share/'+next.zip;
  assert.doesNotMatch(run('unzip','-Z1',archive), /\.zip$/im);
  assert.deepEqual(JSON.parse(run('unzip','-p',archive,'share/version.json')), {...next,zip:''});
});
