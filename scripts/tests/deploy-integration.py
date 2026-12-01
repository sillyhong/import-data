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
    write(stage/'deploy-db-backup.js', 'console.log("fixture database backup");\n')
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
        backups=list((root/'backups').iterdir()); assert len(backups)==1
        assert (backups[0]/'mysql-all.sql.gz').is_file()
        if unsafe_build:
            assert result.returncode != 0 and '需要安装脚本' in result.stdout,result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf,result.stdout
            assert not (root/'pm2.log').exists(),'API must remain running when a dependency needs a skipped hook'
        elif fail_nginx:
            assert result.returncode != 0 and current==old and 'old' in marker and str(old_web) in conf,result.stdout
            assert '回滚' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        elif fail_live_install:
            assert result.returncode != 0 and 'fixture-live-install-failure' in result.stdout, result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf, result.stdout
            assert '回滚' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        elif fail_install:
            assert result.returncode != 0 and 'fixture-install-failure' in result.stdout, result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf, result.stdout
            assert not (root/'pm2.log').exists(), 'API must remain running when installation fails'
        elif fail:
            assert result.returncode != 0, result.stdout
            assert current==old and 'old' in marker and str(old_web) in conf, result.stdout
            assert '回滚' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1
        else:
            assert result.returncode==0, result.stdout
            assert current==target and 'new' in marker and '/import-desk-releases/' in conf, result.stdout
            assert (backups[0]/'dependencies/node_modules/marker').is_symlink() or (backups[0]/'dependencies/node_modules/marker/index.js').is_file()
        label = 'UNSAFE BUILD HOOK' if unsafe_build else ('NGINX FAILURE' if fail_nginx else ('LIVE DEPENDENCY FAILURE' if fail_live_install else ('DEPENDENCY INSTALL FAILURE' if fail_install else ('FAILURE ROLLBACK' if fail else 'VERSION + DEPENDENCY UPGRADE'))))
        print(label + ': passed')
    finally:
        shutil.rmtree(root)

def migration_scenario(mode):
    root=Path('/tmp/import-data-deploy-test.' + os.urandom(8).hex()); root.mkdir(mode=0o700)
    try:
        project,stage,_,_,old_web,env=setup(root)
        # Model the actual server: the old commit predates pnpm, but four
        # verified migration files already exist in its working tree.
        migrated_ignore=(project/'.gitignore').read_text() + '# verified migration\n'
        write(project/'.gitignore', migrated_ignore.replace('/.pnpm-store/\n','').replace('/.pnpm-cache/\n','').replace('# verified migration\n',''))
        run(['git','rm','--cached','-q','pnpm-lock.yaml','pnpm-workspace.yaml'],cwd=project)
        run(['git','add','.gitignore'],cwd=project)
        run(['git','commit','-qm','old production baseline'],cwd=project)
        old=run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()
        write(project/'.gitignore',migrated_ignore)
        package=json.loads((project/'package.json').read_text()); package['migration']='verified'
        write(project/'package.json',json.dumps(package))
        names=['.gitignore','package.json','pnpm-lock.yaml','pnpm-workspace.yaml']
        overlay={n:(project/n).read_bytes() for n in names}
        write(root/'migration.sha256',''.join(hashlib.sha256(overlay[n]).hexdigest()+'  '+n+'\n' for n in names))
        source=root/'migration-source'; run(['git','clone','-q',str(project),str(source)])
        run(['git','config','user.name','Fixture'],cwd=source)
        run(['git','config','user.email','fixture@example.invalid'],cwd=source)
        for name in names: (source/name).write_bytes(overlay[name])
        write(source/'api-update.js','module.exports = "updated";\n')
        run(['git','add','.'],cwd=source); run(['git','commit','-qm','migration and change'],cwd=source)
        target=run(['git','rev-parse','HEAD'],cwd=source).stdout.strip()
        (stage/'source.bundle').unlink(); run(['git','bundle','create',str(stage/'source.bundle'),'HEAD','^'+old],cwd=source)
        if mode=='rollback': (root/'fail-asset').touch()
        elif mode in ('merge_fail','collision'):
            real_git=shutil.which('git'); assert real_git
            mutation = "printf 'external edit\\n' > \"$DEPLOY_TEST_ROOT/project/package.json\"\n" if mode=='collision' else ''
            write(root/'bin/git',f'#!/bin/sh\nif [ "$1" = merge ]; then\n{mutation}echo fixture-merge-failure >&2\nexit 42\nfi\nexec "{real_git}" "$@"\n',True)
        elif mode=='unknown': write(project/'user-file.txt','keep me\n')
        elif mode=='hidden':
            run(['git','update-index','--assume-unchanged','vendor/marker/index.js'],cwd=project)
            write(project/'vendor/marker/index.js','hidden user edit\n')
        elif mode=='tampered': write(project/'package.json',(project/'package.json').read_text()+' ')
        elif mode=='mismatch':
            write(source/'package.json',(source/'package.json').read_text()+' ')
            run(['git','add','package.json'],cwd=source); run(['git','commit','-qm','different metadata'],cwd=source)
            target=run(['git','rev-parse','HEAD'],cwd=source).stdout.strip()
            (stage/'source.bundle').unlink(); run(['git','bundle','create',str(stage/'source.bundle'),'HEAD','^'+old],cwd=source)
        result=run(['bash',str(SCRIPT),str(stage),target],env=env,check=False)
        current=run(['git','rev-parse','HEAD'],cwd=project).stdout.strip()
        if mode=='success':
            assert result.returncode==0 and current==target, result.stdout
            assert not run(['git','status','--porcelain'],cwd=project).stdout.strip()
            assert (project/'api-update.js').exists()
        else:
            assert result.returncode != 0 and current==old, result.stdout
            assert str(old_web) in (root/'nginx.conf').read_text()
            for name in names:
                if mode=='collision':
                    continue
                expected=overlay[name]+(b' ' if mode=='tampered' and name=='package.json' else b'')
                assert (project/name).read_bytes()==expected, name
            if mode in ('unknown','hidden','tampered','mismatch'):
                assert not (root/'pm2.log').exists(), 'API must not stop on validation failures'
            if mode=='unknown': assert (project/'user-file.txt').read_text()=='keep me\n'
            if mode=='hidden': assert (project/'vendor/marker/index.js').read_text()=='hidden user edit\n'
            if mode=='merge_fail':
                assert 'fixture-merge-failure' in result.stdout and (root/'pm2.log').read_text().count('restart') >= 1,result.stdout
            if mode=='collision':
                assert (project/'package.json').read_text()=='external edit\n'
                assert '自动回滚未完全验证' in result.stdout and '拒绝覆盖' in result.stdout,result.stdout
        assert (project/'config/.prod').read_text()=='secret fixture\n'
        print('MIGRATION '+mode.upper()+': passed')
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
    for case in ('success','rollback','merge_fail','collision','unknown','hidden','tampered','mismatch'):
        migration_scenario(case)
    symlink_stage_scenario()
