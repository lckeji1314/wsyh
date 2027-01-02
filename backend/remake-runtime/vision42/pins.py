"""Version-pinned peer imports for the serial caller. No source path is accepted from data."""
from contextlib import contextmanager
from hashlib import sha256
import importlib
import json
from pathlib import Path
import sys
from threading import RLock

from engine.common.serialization import digest,file_digest,write_json
from guard import BR,FROZEN

GROUPS={'A':('a02',('plan02',)), 'B':('camera03',('camera03_r42',)),
        'C':('c04',('motion04','continuity04','easing05','layers05'))}
LOCK=RLock()


def need(ok,code):
    if not ok:raise ValueError(code)


def _read(root,key):
    p=root/key
    need(type(key) is str and ':' not in key and '\\' not in key and '..' not in Path(key).parts and
         p.resolve()==p and p.is_relative_to(root) and p.is_file(),'UNSAFE_OR_ABSENT_PEER')
    return file_digest(p)


def _roster(letter,trial):
    name,packages=GROUPS[letter]
    root=BR/name/'r42'
    manifest=root/'exchange_v42/manifest.json'
    if not manifest.is_file():
        return dict(available=False,status='absent',reason='NO_R42_PACKAGE')
    h=file_digest(manifest)
    m=json.loads(manifest.read_bytes())
    need(m.get('schema_version')=='wsyh.exchange.v42' and m.get('branch') in (name,letter)
         and m.get('status') in ('working','partial','ready'),'BAD_R42_MANIFEST')
    rt=dict(status=m['status'],version=m.get('version'),manifest_sha256=h,
            mode='integration' if m['status']=='ready' else 'trial',available=False)
    if m['status']!='ready' and (not trial or m['status']!='partial'):
        return dict(rt,reason='NOT_READY')
    need(set({'A':['02'],'B':['03'],'C':['04','05']}[letter])<=set(m['modules']),'WRONG_MODULES')
    allowed={k for k in m['sources'] if k.split('/')[0] in packages and k.endswith('.py')}
    actual={p.relative_to(root).as_posix() for pkg in packages for p in (root/pkg).rglob('*.py')}
    if letter=='B':
        actual.add('licenses/manifest.json')
        if 'licenses/manifest.json' in m['sources']:allowed.add('licenses/manifest.json')
    if allowed!=actual or not all(f'{x}/__init__.py' in actual for x in packages):
        return dict(rt,reason='R42_RUNTIME_SET_MISMATCH')
    observed={k:_read(root,k) for k in sorted(actual)}
    if any(m['sources'][k]!=h for k,h in observed.items()):
        return dict(rt,reason='R42_RUNTIME_DRIFT')
    # Base runtime is immutable in the packaged layout. Do not import tests
    # or QA entry points from the publisher's wider development tree.
    base={k:_read(root.parent,k) for k in sorted(m.get('base_sources',{}))
          if k.startswith('r41/transitions41/') and k.endswith('.py')}
    if any(v!=m['base_sources'][k] for k,v in base.items()):
        return dict(rt,reason='A41_RUNTIME_DRIFT')
    need(h==file_digest(manifest),'R42_MANIFEST_CHANGED')
    rt.update(available=True,runtime=observed,base=base,derived_from=m.get('derived_from'))
    return rt


def runtime(trial=False):
    from engine.common.versions import implementation_id
    implementation_id.cache_clear()
    need(implementation_id()==FROZEN,'WRONG_PARENT')
    a41=BR/'a02/r41'
    base={p.relative_to(a41).as_posix():file_digest(p) for p in sorted((a41/'transitions41').glob('*.py'))}
    manifest=a41/'exchange_v41/manifest.json'
    pub=json.loads(manifest.read_bytes())
    need(pub['status']=='ready' and pub['schema_version']=='wsyh.exchange.v41' and base and
         all(pub['sources'].get(k)==h for k,h in base.items()),'A41_UNVERIFIED')
    profiles={k:_roster(k,trial) for k in GROUPS}
    own={p.name:file_digest(p) for p in sorted(Path(__file__).parent.glob('*.py'))}
    return dict(schema_version='r42.visual.sources.1',engine=FROZEN,trial=bool(trial),
                A41=dict(runtime=base,manifest_sha256=file_digest(manifest)),adapter=own,**profiles)


def _names(names,key):
    return key.split('.',1)[0] in names


@contextmanager
def modules(versions):
    """Use a scoped Python import table, including any previous C04 modules."""
    roots={k:BR/name/'r42' for k,(name,_) in GROUPS.items()}
    entries={'transitions41':(BR/'a02/r41',versions['A41']['runtime'])}
    for k,(_,names) in GROUPS.items():
        if versions[k]['available']:
            entries.update({name:(roots[k],versions[k]['runtime']) for name in names})
    names=set(entries)
    with LOCK:
        old=list(sys.path)
        before={k:mod for k,mod in list(sys.modules.items()) if _names(names,k)}
        for k in before:del sys.modules[k]
        try:
            sys.path[:0]=list(dict.fromkeys(str(root) for root,_ in entries.values()))
            importlib.invalidate_caches()
            imports={k:importlib.import_module(k) for k in entries}
            yield imports
            for fullname,mod in list(sys.modules.items()):
                if not _names(names,fullname):continue
                root,pins=entries[fullname.split('.',1)[0]]
                if not getattr(mod,'__file__',None):
                    origin=root.joinpath(*fullname.split('.'))
                    need(list(map(Path,mod.__path__))==[origin] and origin.resolve()==origin,'BAD_PEER_NAMESPACE')
                    continue
                path=Path(mod.__file__).resolve()
                need(path.is_relative_to(root) and pins.get(path.relative_to(root).as_posix())==file_digest(path),
                     'FOREIGN_VISUAL_MODULE')
        finally:
            for k in list(sys.modules):
                if _names(names,k):del sys.modules[k]
            sys.modules.update(before)
            sys.path[:]=old


def save_runtime(folder,pins):
    for label in ('A','B','C','A41'):
        if 'manifest_sha256' not in pins[label]:continue
        origin=BR/GROUPS[label[0]][0]/('r41/exchange_v41' if label=='A41' else 'r42/exchange_v42')
        payload=(origin/'manifest.json').read_bytes()
        need(sha256(payload).hexdigest()==pins[label]['manifest_sha256'],'VISUAL_MANIFEST_DRIFT')
        with (folder/(label+'.manifest.json')).open('xb') as f:f.write(payload)
    write_json(folder/'producer.json',pins)
    return digest(pins)

