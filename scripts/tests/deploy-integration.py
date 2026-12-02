#!/usr/bin/env python3
"""Exercise the real deployment script against disposable Git/PM2/Nginx fixtures."""
import json
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

SCRIPT = Path(__file__).resolve().parents[1] / 'deploy-remote.sh'

def run(args, cwd=None, env=None, check=True):
    return subprocess.run(args, cwd=cwd, env=env, universal_newlines=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=check)

def write(path, content, executable=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding='utf-8')
    if executable:
        path.chmod(0o755)

def setup(root):
    (root / '.isolated-test').touch()
    project = root / 'project'
    project.mkdir()
    run(['git', 'init', '-q'], cwd=project)
    run(['git', 'config', 'user.name', 'Fixture'], cwd=project)
    run(['git', 'config', 'user.email', 'fixture@example.invalid'], cwd=project)
    write(project / '.gitignore', 'node_modules/\n/.pnpm-store/\n/.pnpm-cache/\nconfig/.prod\n')
    write(project / 'pnpm-workspace.yaml', 'storeDir: .pnpm-store\ncacheDir: .pnpm-cache/pnpm\nverifyDepsBeforeRun: error\n')
    write(project / 'config/.prod', 'secret fixture\n')
    write(project / 'vendor/marker/package.json', json.dumps({'name':'marker','version':'1.0.0','main':'index.js'}))
    write(project / 'vendor/marker/index.js', 'module.exports = "old";\n')
    write(project / 'package.json', json.dumps({'name':'fixture','version':'1.0.0','engines':{'node':'24.23.0','pnpm':'11.29.0'},'packageManager':'pnpm@11.29.0','dependencies':{'marker':'file:vendor/marker'}}))
    run(['pnpm', 'install', '--lockfile-only', '--ignore-scripts', '--offline'], cwd=project)
    run(['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts', '--offline'], cwd=project)
    run(['git', 'add', '.'], cwd=project)
    run(['git', 'commit', '-qm', 'old'], cwd=project)
    old = run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()
    source = root / 'source'
    run(['git','clone','-q',str(project),str(source)])
    run(['git','config','user.name','Fixture'],cwd=source)
    run(['git','config','user.email','fixture@example.invalid'],cwd=source)
    write(source / 'vendor/marker/package.json', json.dumps({'name':'marker','version':'2.0.0','main':'index.js'}))
    write(source / 'vendor/marker/index.js', 'module.exports = "new";\n')
    write(source / 'package.json', json.dumps({'name':'fixture','version':'2.0.0','engines':{'node':'24.23.0','pnpm':'11.29.0'},'packageManager':'pnpm@11.29.0','dependencies':{'marker':'file:vendor/marker'}}))
    run(['pnpm','install','--lockfile-only','--ignore-scripts','--offline'],cwd=source)
    run(['git','add','.'],cwd=source)
    run(['git','commit','-qm','new'],cwd=source)
    target=run(['git','rev-parse','HEAD'],cwd=source).stdout.strip()
    stage=root / 'stage'; stage.mkdir()
    run(['git','bundle','create',str(stage/'source.bundle'),'HEAD','^'+old],cwd=source)
    build=root / 'build'; write(build/'index.html','new frontend')
    write(build/'asset-manifest.json',json.dumps({'files':{'main.js':'/app/static/js/main.fixture.js'}}))
    write(build/'static/js/main.fixture.js','new javascript')
    with tarfile.open(stage/'build.tar.gz','w:gz') as tar:
        for item in build.iterdir(): tar.add(item,arcname=item.name)
    shutil.copy2(SCRIPT.parent/'deploy-check-builds.js', stage/'deploy-check-builds.js')
    old_web=root/'wwwroot/old'; write(old_web/'app/index.html','old frontend')
    write(root/'nginx.conf',f'location ^~ /app/ {{\n root {old_web};\n try_files $uri /app/index.html;\n}}\n')
    mocks=root/'bin'; mocks.mkdir()
    write(mocks/'systemctl','#!/bin/sh\nexit 0\n',True)
    write(mocks/'nginx','#!/bin/sh\nexit 0\n',True)
    write(mocks/'sleep','#!/bin/sh\nexit 0\n',True)
    write(mocks/'pm2', '#!/bin/sh\nif [ "$1" = jlist ]; then echo \'[{"name":"import-data-api","pm2_env":{"status":"online"}}]\'; else echo "$1" >> "$DEPLOY_TEST_ROOT/pm2.log"; fi\n',True)
    write(mocks/'curl', '''#!/usr/bin/env python3
import json, os, re, sys
from pathlib import Path
args=sys.argv[1:]; url=next(x for x in args if x.startswith('http')); root=Path(os.environ['DEPLOY_TEST_ROOT']); data=b''
if '/static/js/' in url:
    conf=(root/'nginx.conf').read_text(); web=Path(re.search(r'root\\s+([^;]+);',conf).group(1)); data=(web/url.split('127.0.0.1',1)[1].lstrip('/')).read_bytes()
    if (root/'fail-asset').exists(): data=b'wrong asset'
elif 'getImportgenius' in url: data=b'{"data":[]}'
elif 'getImportyeti/summary' in url: data=b'{"shipments":0}'
elif '/tasks' in url and ':8081' in url: data=b'{"environment":"production","activeRunId":null,"schedulers":[]}'
else: data=b'{}'
if '-o' in args:
    dest=args[args.index('-o')+1]
    if dest != '/dev/null': Path(dest).write_bytes(data)
else: sys.stdout.buffer.write(data)
''',True)
    env=os.environ.copy();env.update(DEPLOY_TEST_ROOT=str(root),PATH=str(mocks)+os.pathsep+env['PATH'],npm_config_offline='true',npm_config_ignore_scripts='true')
    return project,stage,old,target,old_web,env

def scenario(fail, fail_install=False, fail_live_install=False, fail_nginx=False, unsafe_build=False):
    root=Path('/tmp/import-data-deploy-test.' + os.urandom(8).hex()); root.mkdir(mode=0o700)
    try:
        project,stage,old,target,old_web,env=setup(root)
        if fail: (root/'fail-asset').touch()
        if fail_install: write(root/'bin/pnpm','#!/bin/sh\nif [ "$1" = --version ]; then echo 11.29.0; exit 0; fi\necho fixture-install-failure >&2\nexit 42\n',True)
        if fail_live_install:
            real_pnpm=shutil.which('pnpm')
            assert real_pnpm
            write(root/'bin/pnpm',f'#!/bin/sh\nif [ "$1" = --version ]; then echo 11.29.0; exit 0; fi\nif [ "$PWD" = "$DEPLOY_TEST_ROOT/project" ]; then echo fixture-live-install-failure >&2; exit 42; fi\nexec "{real_pnpm}" "$@"\n',True)
        if fail_nginx:
            write(root/'bin/nginx', '#!/bin/sh\nif [ "$1" = -t ] && [ ! -f "$DEPLOY_TEST_ROOT/nginx-failed" ]; then touch "$DEPLOY_TEST_ROOT/nginx-failed"; exit 1; fi\nexit 0\n', True)
        if unsafe_build:
            source=root/'source'; marker=source/'vendor/marker/package.json'
            pkg=json.loads(marker.read_text());pkg['scripts']={'install':'node should-never-run.js'}
            write(marker,json.dumps(pkg))
            run(['pnpm','install','--lockfile-only','--ignore-scripts','--offline'],cwd=source)
            run(['git','add','.'],cwd=source);run(['git','commit','-qm','unsafe build hook'],cwd=source)
            target=run(['git','rev-parse','HEAD'],cwd=source).stdout.strip()
            (stage/'source.bundle').unlink();run(['git','bundle','create',str(stage/'source.bundle'),'HEAD','^'+old],cwd=source)
        result=run(['bash',str(SCRIPT),str(stage),target],env=env,check=False)
        current=run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()
        marker=(project/'node_modules/marker/index.js').read_text()
        conf=(root/'nginx.conf').read_text()
        assert (project/'config/.prod').read_text() == 'secret fixture\n'
        assert not (root/'deploy.lock').exists()
        assert not (root/'backups').exists()
        if unsafe_build:
            assert result.returncode != 0 and '需要安装脚本' in result.stdout,result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf,result.stdout
            assert not (root/'pm2.log').exists(),'API must remain running when a dependency needs a skipped hook'
        elif fail_nginx:
            assert result.returncode != 0 and current==target and 'new' in marker and str(old_web) not in conf,result.stdout
            assert '尝试启动' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        elif fail_live_install:
            assert result.returncode != 0 and 'fixture-live-install-failure' in result.stdout, result.stdout
            assert current==target and 'new' in marker and str(old_web) in conf, result.stdout
            assert '尝试启动' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        elif fail_install:
            assert result.returncode != 0 and 'fixture-install-failure' in result.stdout, result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf, result.stdout
            assert not (root/'pm2.log').exists(), 'API must remain running when installation fails'
        elif fail:
            assert result.returncode != 0, result.stdout
            assert current==target and 'new' in marker and str(old_web) not in conf, result.stdout
            assert '尝试启动' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        else:
            assert result.returncode==0, result.stdout
            assert current==target and 'new' in marker and '/import-desk-releases/' in conf, result.stdout
        label = 'UNSAFE BUILD HOOK' if unsafe_build else ('NGINX FAILURE' if fail_nginx else ('LIVE DEPENDENCY FAILURE' if fail_live_install else ('DEPENDENCY INSTALL FAILURE' if fail_install else ('FAILURE RESTART' if fail else 'VERSION + DEPENDENCY UPGRADE'))))
        print(label + ': passed')
    finally:
        shutil.rmtree(root)

def dirty_scenario():
    root=Path('/tmp/import-data-deploy-test.' + os.urandom(8).hex()); root.mkdir(mode=0o700)
    try:
        project,stage,old,target,_,env=setup(root)
        write(project/'user-file.txt','keep me\n')
        result=run(['bash',str(SCRIPT),str(stage),target],env=env,check=False)
        assert result.returncode != 0 and '生产工作区存在未提交更改' in result.stdout,result.stdout
        assert run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()==old
        assert not (root/'pm2.log').exists()
        assert not (root/'backups').exists()
        print('DIRTY TREE: stopped without creating backups')
    finally:
        shutil.rmtree(root)

def symlink_stage_scenario():
    root=Path('/tmp/import-data-deploy-test.' + os.urandom(8).hex()); root.mkdir(mode=0o700)
    try:
        project,stage,old,target,_,env=setup(root)
        real=root/'stage-original';stage.rename(real);stage.symlink_to(real, target_is_directory=True)
        result=run(['bash',str(SCRIPT),str(stage),target],env=env,check=False)
        assert result.returncode!=0 and '符号链接' in result.stdout,result.stdout
        assert (real/'source.bundle').is_file() and not (root/'pm2.log').exists()
        assert run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()==old
        print('SYMLINK STAGE: stopped without touching target')
    finally:
        shutil.rmtree(root)

if __name__ == '__main__':
    scenario(False)
    scenario(True)
    scenario(False, fail_install=True)
    scenario(False, fail_live_install=True)
    scenario(False, fail_nginx=True)
    scenario(False, unsafe_build=True)
    dirty_scenario()
    symlink_stage_scenario()
