#!/usr/bin/env python3
"""Skipped pnpm lifecycle scripts and pnpm hooks must not silently break releases."""
import json, os, subprocess, tempfile
from pathlib import Path

script=Path(__file__).resolve().parents[1]/'deploy-check-builds.js'
with tempfile.TemporaryDirectory(prefix='deploy-build-hooks.') as directory:
    root=Path(directory); (root/'package.json').write_text('{"name":"fixture","version":"1.0.0"}')
    package=root/'node_modules/.pnpm/native@1.0.0/node_modules/native';package.mkdir(parents=True)
    def run(name='native',version='1.0.0',scripts=None,gyp=False,root_script=False):
        (root/'package.json').write_text(json.dumps({'name':'fixture','version':'1.0.0','scripts':{'prepare':'node prepare.js'} if root_script else {}}))
        (package/'package.json').write_text(json.dumps({'name':name,'version':version,'scripts':scripts or {}}))
        marker=package/'binding.gyp'
        if gyp:marker.touch()
        elif marker.exists():marker.unlink()
        return subprocess.run(['node',str(script),str(root)],text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    banner='node -e "try{require(\'./postinstall\')}catch(e){}"'
    assert run().returncode==0
    assert run(name='core-js',version='3.37.1',scripts={'postinstall':banner}).returncode==0
    assert run(name='core-js',version='3.37.2',scripts={'postinstall':banner}).returncode!=0
    assert run(scripts={'install':'node setup.js'}).returncode!=0
    assert run(scripts={'postinstall':'node setup.js'}).returncode!=0
    assert run(gyp=True).returncode!=0
    assert run(root_script=True).returncode!=0
    marker=package/'package.json';marker.unlink();marker.symlink_to(root/'outside.json')
    (root/'outside.json').write_text('{"name":"outside"}')
    result=subprocess.run(['node',str(script),str(root)],text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    assert result.returncode!=0 and '不在隔离目录内' in result.stdout
    marker.unlink();marker.write_text('{"name":"native","version":"1.0.0"}')
    (root/'package.json').write_text('{"name":"fixture","version":"1.0.0"}')
    hook=root/'.pnpmfile.cjs';hook.write_text('require("fs").writeFileSync("HOOK_RAN","yes"); module.exports = {}')
    result=subprocess.run(['node',str(script),str(root),'--preflight'],cwd=root,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    assert result.returncode!=0 and not (root/'HOOK_RAN').exists()
    hook.unlink();(root/'pnpm-workspace.yaml').write_text('configDependencies:\n  example: 1.0.0\n')
    result=subprocess.run(['node',str(script),str(root),'--preflight'],cwd=root,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    assert result.returncode!=0
    clean=root/'clean';clean.mkdir()
    (clean/'package.json').write_text('{"name":"fixture","version":"1.0.0"}')
    config=clean/'pnpm-workspace.yaml'
    config.write_text('storeDir: .pnpm-store\ncacheDir: .pnpm-cache/pnpm\n')
    def preflight():
        return subprocess.run(['node',str(script),str(clean),'--preflight'],text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    assert preflight().returncode==0
    config.write_text('storeDir: /tmp/outside\ncacheDir: .pnpm-cache/pnpm\n')
    assert preflight().returncode!=0
    config.write_text('storeDir: .pnpm-store\ncacheDir: .pnpm-cache/pnpm\nnodeLinker: hoisted\n')
    assert preflight().returncode!=0
    config.write_text('storeDir: .pnpm-store\ncacheDir: .pnpm-cache/pnpm\n')
    (clean/'node_modules').symlink_to(root, target_is_directory=True)
    assert preflight().returncode!=0
    print('PNPM SKIPPED HOOKS: reviewed benign hooks accepted; unsafe hooks and symlinks rejected')
