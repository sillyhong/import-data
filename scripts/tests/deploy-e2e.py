#!/usr/bin/env python3
"""Exercise the complete committed-tool deployment path without network access."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

TOOLS=Path(__file__).resolve().parents[1]
def run(args,cwd=None,env=None,check=True):
    return subprocess.run(args,cwd=cwd,env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,check=check)
def write(p,text,executable=False):
    p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
    if executable:p.chmod(0o755)
def scenario(fail):
    root=Path('/tmp/import-data-deploy-test.'+os.urandom(8).hex());root.mkdir(mode=0o700)
    stage=Path('/tmp/import-data-deploy.'+os.urandom(8).hex())
    try:
        (root/'.isolated-test').touch(); dev=root/'developer';dev.mkdir()
        run(['git','init','-q'],dev);run(['git','config','user.name','Fixture'],dev);run(['git','config','user.email','fixture@example.invalid'],dev)
        write(dev/'.gitignore','node_modules/\n/.pnpm-store/\n/.pnpm-cache/\nconfig/.prod\n')
        write(dev/'pnpm-workspace.yaml','storeDir: .pnpm-store\ncacheDir: .pnpm-cache/pnpm\nverifyDepsBeforeRun: error\n')
        (dev/'scripts').mkdir()
        for name in ['deploy.sh','deploy-remote.sh','deploy-db-backup.js','deploy-prepare-merge.sh','deploy-check-builds.js']:
            shutil.copy2(TOOLS/name,dev/'scripts'/name)
        package={'name':'fixture','version':'1.0.0','engines':{'node':'24.23.0','pnpm':'11.29.0'},'packageManager':'pnpm@11.29.0','scripts':{'build':'node build.js'},'dependencies':{'marker':'file:vendor/marker'}}
        write(dev/'package.json',json.dumps(package))
        write(dev/'vendor/marker/package.json',json.dumps({'name':'marker','version':'1.0.0','main':'index.js'}))
        write(dev/'vendor/marker/index.js','module.exports = "old";\n')
        write(dev/'config/environment.js',"exports.getDatabaseSettings=()=>({host:'127.0.0.1',port:3306,user:'fixture',password:'fixture',name:'fixture'});\n")
        write(dev/'build.js', '''const fs=require('fs');fs.mkdirSync('build/static/js',{recursive:true});fs.writeFileSync('build/index.html','committed frontend');fs.writeFileSync('build/static/js/main.fixture.js','committed js');fs.writeFileSync('build/asset-manifest.json',JSON.stringify({files:{'main.js':'/app/static/js/main.fixture.js'}}));\n''')
        run(['pnpm','install','--lockfile-only','--ignore-scripts','--ignore-pnpmfile','--offline'],dev)
        run(['git','add','.'],dev);run(['git','commit','-qm','production base'],dev)
        old=run(['git','rev-parse','HEAD'],dev).stdout.strip()
        project=root/'project';run(['git','clone','-q',str(dev),str(project)])
        write(project/'config/.prod','private fixture\n')
        run(['pnpm','install','--frozen-lockfile','--ignore-scripts','--ignore-pnpmfile','--offline'],project)
        # A committed dependency update followed by unrelated local edits.
        write(dev/'vendor/marker/package.json',json.dumps({'name':'marker','version':'2.0.0','main':'index.js'}))
        write(dev/'vendor/marker/index.js','module.exports = "new";\n')
        package['version']='2.0.0';write(dev/'package.json',json.dumps(package))
        run(['pnpm','install','--lockfile-only','--ignore-scripts','--ignore-pnpmfile','--offline'],dev)
        run(['git','add','.'],dev);run(['git','commit','-qm','target'],dev)
        target=run(['git','rev-parse','HEAD'],dev).stdout.strip()
        write(dev/'build.js','throw new Error("uncommitted build must not run");\n')
        write(dev/'uncommitted-user-file','must not be published\n')
        old_web=root/'wwwroot/old';write(old_web/'app/index.html','old frontend')
        write(root/'nginx.conf',f'location ^~ /app/ {{\n root {old_web};\n try_files $uri /app/index.html;\n}}\n')
        binaries=root/'bin';binaries.mkdir()
        write(binaries/'systemctl','#!/bin/sh\nexit 0\n',True)
        write(binaries/'nginx','#!/bin/sh\nexit 0\n',True)
        write(binaries/'sleep','#!/bin/sh\nexit 0\n',True)
        write(binaries/'mysqldump','#!/bin/sh\nprintf "fixture database backup\\n"\n',True)
        write(binaries/'pm2', '''#!/usr/bin/env python3
import json,os,sys
from pathlib import Path
root=Path(os.environ['DEPLOY_TEST_ROOT'])
if sys.argv[1]=='jlist':print(json.dumps([{'name':'import-data-api','pm2_env':{'status':'online'}}]))
else:
 with (root/'pm2.log').open('a') as f:f.write(sys.argv[1]+'\\n')
''',True)
        write(binaries/'curl', '''#!/usr/bin/env python3
import json,os,re,sys
from pathlib import Path
args=sys.argv[1:];url=next(x for x in args if x.startswith('http'));root=Path(os.environ['DEPLOY_TEST_ROOT']);data=b'{}'
if '/static/js/' in url:
 conf=(root/'nginx.conf').read_text();web=Path(re.search(r'root\\s+([^;]+);',conf).group(1));data=(web/url.split('127.0.0.1',1)[1].lstrip('/')).read_bytes()
 if (root/'fail-asset').exists():data=b'bad asset'
elif 'getImportgenius' in url:data=b'{"data":[]}'
elif 'getImportyeti/summary' in url:data=b'{"shipments":0}'
elif '/tasks' in url and ':8081' in url:data=b'{"environment":"production","activeRunId":null,"schedulers":[]}'
if '-o' in args:
 dest=args[args.index('-o')+1]
 if dest!='/dev/null':Path(dest).write_bytes(data)
else:sys.stdout.buffer.write(data)
''',True)
        write(binaries/'ssh', '''#!/usr/bin/env python3
import os,shlex,shutil,subprocess,sys
from pathlib import Path
root=Path(os.environ['DEPLOY_TEST_ROOT']);stage=Path(os.environ['FAKE_STAGE']);command=sys.argv[-1]
if command=='umask 077; mktemp -d /tmp/import-data-deploy.XXXXXXXX':
 stage.mkdir(mode=0o700);print(stage)
elif command.startswith('bash -s -- '):
 args=shlex.split(command);assert len(args)==5 and args[3]==str(stage)
 dest=root/'stage';shutil.move(stage,dest)
 result=subprocess.run(['bash','-s','--',str(dest),args[4]],input=sys.stdin.buffer.read(),env=os.environ.copy())
 sys.exit(result.returncode)
elif command.startswith('rm -rf '):
 assert stage.name.startswith('import-data-deploy.') and stage.parent==Path('/tmp')
 if stage.is_dir():shutil.rmtree(stage)
else:
 print('Unexpected SSH operation in fixture',file=sys.stderr);sys.exit(2)
''',True)
        write(binaries/'scp', '''#!/usr/bin/env python3
import os,shutil,sys
from pathlib import Path
args=sys.argv[1:];items=[];i=0
while i<len(args):
 if args[i] in ('-i','-o','-P'):i+=2
 else:items.append(args[i]);i+=1
stage=Path(os.environ['FAKE_STAGE']);assert items[-1].endswith(':'+str(stage)+'/')
for src in items[:-1]:
 p=Path(src);assert p.name in ('source.bundle','build.tar.gz','deploy-db-backup.js','deploy-check-builds.js');shutil.copy2(p,stage/p.name)
''',True)
        key=root/'fixture-key';write(key,'not a real key\n');key.chmod(0o600)
        if fail:(root/'fail-asset').touch()
        env=os.environ.copy();env.update(DEPLOY_TEST_ROOT=str(root),FAKE_STAGE=str(stage),DEPLOY_HOST='fixture',DEPLOY_USER='root',DEPLOY_KEY_PATH=str(key),PATH=str(binaries)+os.pathsep+env['PATH'],GIT_CONFIG_COUNT='1',GIT_CONFIG_KEY_0='url.file://'+str(project)+'.insteadOf',GIT_CONFIG_VALUE_0='ssh://root@fixture:22/root/project/import-data',PNPM_CONFIG_OFFLINE='true')
        result=run(['bash',str(dev/'scripts/deploy.sh')],dev,env,False)
        current=run(['git','rev-parse','HEAD'],project).stdout.strip()
        marker=(project/'node_modules/marker/index.js').read_text();conf=(root/'nginx.conf').read_text()
        assert (dev/'build.js').read_text().startswith('throw new Error')
        assert (dev/'uncommitted-user-file').read_text()=='must not be published\n'
        assert not (project/'uncommitted-user-file').exists()
        assert (project/'config/.prod').read_text()=='private fixture\n'
        if fail:
            assert result.returncode!=0 and current==old and 'old' in marker and str(old_web) in conf,result.stdout
            assert '回滚' in result.stdout
            print('END-TO-END FAILURE ROLLBACK: passed; uncommitted work preserved')
        else:
            assert result.returncode==0 and current==target and 'new' in marker,result.stdout
            import re
            deployed=Path(re.search(r'root\s+([^;]+);',conf).group(1))/'app/index.html'
            assert deployed.read_text()=='committed frontend'
            assert not run(['git','status','--porcelain'],project).stdout.strip()
            print('END-TO-END PNPM DEPLOY: passed; uncommitted work excluded')
    finally:
        if stage.exists() and stage.parent==Path('/tmp') and stage.name.startswith('import-data-deploy.'):shutil.rmtree(stage)
        shutil.rmtree(root)
for fail in (False,True):scenario(fail)
