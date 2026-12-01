#!/usr/bin/env python3
"""Ensure uncommitted deployment tools never reach an SSH connection."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

source=Path(__file__).resolve().parents[1]
def run(args,cwd,env=None,check=True):
    return subprocess.run(args,cwd=cwd,env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,check=check)
with tempfile.TemporaryDirectory(prefix='deploy-control-guard.') as directory:
    root=Path(directory);scripts=root/'scripts';scripts.mkdir()
    for name in ['deploy.sh','deploy-remote.sh','deploy-db-backup.js','deploy-prepare-merge.sh','deploy-check-builds.js']:
        shutil.copy2(source/name,scripts/name)
    run(['git','init','-q'],root);run(['git','config','user.name','Fixture'],root);run(['git','config','user.email','fixture@example.invalid'],root)
    run(['git','add','.'],root);run(['git','commit','-qm','committed controls'],root)
    env=os.environ.copy();env.update(DEPLOY_HOST='invalid.example',DEPLOY_KEY_PATH='/does-not-exist')
    result=run(['bash',str(scripts/'deploy.sh')],root,env,False)
    assert result.returncode!=0 and 'SSH 密钥不存在' in result.stdout,result.stdout
    with (scripts/'deploy-remote.sh').open('a') as f:f.write('\n# local edit\n')
    result=run(['bash',str(scripts/'deploy.sh')],root,env,False)
    assert result.returncode!=0 and '未提交或与当前提交不一致' in result.stdout,result.stdout
    assert 'SSH 密钥不存在' not in result.stdout,result.stdout
    print('COMMITTED CONTROL: accepted; MODIFIED CONTROL: stopped before SSH')
