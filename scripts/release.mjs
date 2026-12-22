import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, tag] = process.argv.slice(2);
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.[1-9]\d*)?$/.test(tag)) {
  throw Error('需要版本标签，例如 v0.2.7 或 v0.2.8-beta.1');
}
const version = tag.slice(1);
const json = path => JSON.parse(readFileSync(path,'utf8'));
const write = (path,data) => writeFileSync(path,JSON.stringify(data,null,2)+'\n');
const out = 'dist/release';
const mac = 'Mailite.app.tar.gz';
const win = 'Mailite_x64-setup.exe';
const dmg = 'Mailite_' + version + '_aarch64.dmg';
const bundle = process.argv[4] || (process.platform === 'win32'
  ? 'src-tauri/target/x86_64-pc-windows-msvc/release/bundle'
  : 'src-tauri/target/release/bundle');

function syncVersion() {
  for (const path of ['package.json','package-lock.json','src-tauri/tauri.conf.json']) {
    const config = json(path);
    config.version = version;
    if (config.packages) config.packages[''].version = version;
    write(path,config);
  }
  const cargo = 'src-tauri/Cargo.toml';
  writeFileSync(cargo,readFileSync(cargo,'utf8').replace(/^version = ".*"$/m,'version = "' + version + '"'));
}

function collect() {
  mkdirSync(out,{recursive:true});
  const windows = process.platform === 'win32' || bundle.includes('x86_64-pc-windows');
  const input = windows ? join(bundle,'nsis','Mailite_' + version + '_x64-setup.exe') : join(bundle,'macos',mac);
  const name = windows ? win : mac;
  execFileSync('cargo',['run','--locked','--manifest-path','src-tauri/Cargo.toml','--example','verify_update','--',input],{stdio:'inherit'});
  copyFileSync(input,join(out,name));
  copyFileSync(input+'.sig',join(out,name+'.sig'));
  if (!windows) copyFileSync(join(bundle,'dmg',dmg),join(out,dmg));
}

function generate() {
  const platforms = {};
  for (const [platform,name] of [['darwin-aarch64',mac],['windows-x86_64',win]]) {
    const file = join(out,name);
    const signature = readFileSync(file+'.sig','utf8').trim();
    if (!signature || !statSync(file).size) throw Error('更新包或签名为空');
    platforms[platform] = {
      url:'https://github.com/astadon/mailite/releases/download/'+tag+'/'+name,
      signature, size:statSync(file).size,
    };
  }
  const notes = readFileSync('dist/notes.md','utf8').trim();
  if (!notes) throw Error('请填写更新说明');
  write(join(out,'latest.json'),{version,notes,pub_date:new Date().toISOString(),platforms});
  for (const name of [mac,win,dmg,'latest.json']) {
    const file = join(out,name);
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
    writeFileSync(file+'.sha256',hash+'  '+name+'\n');
  }
}

if (mode === 'version') syncVersion();
else if (mode === 'collect' && json('package.json').version === version) collect();
else if (mode === 'manifest') generate();
else throw Error('发布参数或版本号不匹配');
