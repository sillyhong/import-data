#!/usr/bin/env python3
"""Prove isolated deployment merges committed histories without workspace edits."""
import os
from pathlib import Path
import subprocess
import tempfile

SCRIPT=Path(__file__).resolve().parents[1]/'deploy-prepare-merge.sh'
def run(args, cwd=None, check=True):
 return subprocess.run(args,cwd=cwd,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,check=check)
def commit(repo, filename, content, message):
 (repo/filename).write_text(content);run(['git','add',filename],repo);run(['git','commit','-qm',message],repo)
 return run(['git','rev-parse','HEAD'],repo).stdout.strip()
with tempfile.TemporaryDirectory(prefix='import-data-merge-test.') as d:
 root=Path(d); base=root/'base';base.mkdir();run(['git','init','-q'],base)
 run(['git','config','user.name','Fixture'],base);run(['git','config','user.email','fixture@example.invalid'],base)
 ancestor=commit(base,'base.txt','base\n','base')
 prod=root/'production';run(['git','clone','-q',str(base),str(prod)]);run(['git','config','user.name','Fixture'],prod);run(['git','config','user.email','fixture@example.invalid'],prod)
 prod_head=commit(prod,'production.txt','production\n','production')
 target=commit(base,'target.txt','committed\n','target')
 (base/'target.txt').write_text('uncommitted secret fixture\n')
 checkout=root/'checkout';run(['git','clone','-q','--no-checkout',str(base),str(checkout)]);run(['git','checkout','--detach','-q',target],checkout)
 result=run(['bash',str(SCRIPT),str(checkout),str(prod)],check=False)
 assert result.returncode==0,result.stdout
 merged=run(['git','rev-parse','HEAD'],checkout).stdout.strip()
 run(['git','merge-base','--is-ancestor',prod_head,merged],checkout)
 run(['git','merge-base','--is-ancestor',target,merged],checkout)
 assert (checkout/'target.txt').read_text()=='committed\n'
 assert (base/'target.txt').read_text()=='uncommitted secret fixture\n'
 assert (checkout/'production.txt').read_text()=='production\n'
 print('DIVERGED COMMITTED HISTORIES: passed; local uncommitted file excluded')
 # Divergent edits to the same file must stop, leaving production unchanged.
 other=root/'other';run(['git','clone','-q',str(base),str(other)]);run(['git','config','user.name','Fixture'],other);run(['git','config','user.email','fixture@example.invalid'],other)
 run(['git','checkout','--detach','-q',ancestor],other);commit(other,'base.txt','target conflict\n','conflict target')
 run(['git','checkout','--detach','-q',ancestor],prod);commit(prod,'base.txt','production conflict\n','conflict prod')
 before=run(['git','rev-parse','HEAD'],prod).stdout.strip()
 result=run(['bash',str(SCRIPT),str(other),str(prod)],check=False)
 assert result.returncode!=0 and '冲突' in result.stdout,result.stdout
 assert run(['git','rev-parse','HEAD'],prod).stdout.strip()==before
 assert not run(['git','status','--porcelain'],other).stdout.strip()
 print('MERGE CONFLICT: stopped safely')

# Exercise the real reviewed migration handoff when its local Git objects are
# available. Production can advance after the original Node 24 hotfix; its
# newer committed changes must also remain ancestors of the release.
repository=SCRIPT.parents[1]
handoff='564af994662f9141da836143b7be16a0366fe970'
if run(['git','cat-file','-e',handoff+'^{commit}'],cwd=repository,check=False).returncode==0:
 with tempfile.TemporaryDirectory(prefix='import-data-handoff-test.') as d:
  root=Path(d);prod=root/'production';checkout=root/'checkout'
  run(['git','clone','-q','--shared','--no-checkout',str(repository),str(prod)])
  run(['git','checkout','--detach','-q',handoff+'^2'],prod)
  run(['git','config','user.name','Fixture'],prod);run(['git','config','user.email','fixture@example.invalid'],prod)
  run(['git','-c','core.hooksPath=/dev/null','cherry-pick','6642caa58d60d774331814fb3301ba953b770067'],prod)
  prod_head=commit(prod,'production-descendant-fixture.txt','keep production commit\n','production descendant')
  run(['git','clone','-q','--shared','--no-checkout',str(repository),str(checkout)])
  run(['git','checkout','--detach','-q','6642caa58d60d774331814fb3301ba953b770067'],checkout)
  target=run(['git','rev-parse','HEAD'],checkout).stdout.strip()
  result=run(['bash',str(SCRIPT),str(checkout),str(prod)],check=False)
  assert result.returncode==0,result.stdout
  merged=run(['git','rev-parse','HEAD'],checkout).stdout.strip()
  run(['git','merge-base','--is-ancestor',prod_head,merged],checkout)
  run(['git','merge-base','--is-ancestor',target,merged],checkout)
  assert (checkout/'production-descendant-fixture.txt').read_text()=='keep production commit\n'
  print('NODE 24 HANDOFF WITH LATER PRODUCTION COMMIT: preserved')
else:
 print('NODE 24 HANDOFF TEST: skipped; local migration object unavailable')
