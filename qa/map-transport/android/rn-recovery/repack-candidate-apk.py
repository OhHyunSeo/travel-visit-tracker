"""Install a QA-only Hermes bundle into the pinned native emulator fixture."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile
from zipfile import ZipFile, ZipInfo


ROW_APK_HASHES = {
    '439a93d62b103753819c99f813fe03fd4af5cdea597403f0a5f7232ca5a6d7dd',
    '16ca93a3e4792144d0bc8791c1ce3c742c88c61b3d1681689011328b6548ecf1',
}
SIGNATURE = re.compile(r'META-INF/(?:MANIFEST[.]MF|[^/]+[.](?:SF|RSA|DSA|EC))$', re.I)


def payloads(apk):
    with ZipFile(apk) as archive:
        names = [name for name in archive.namelist() if not SIGNATURE.fullmatch(name)]
        if len(names) != len(set(names)):
            raise ValueError('Duplicate APK entry')
        return {name: (archive.getinfo(name).compress_type, sha256(archive.read(name)).hexdigest())
                for name in names}


def certificate(apk, apksigner):
    output = subprocess.check_output([apksigner, 'verify', '--verbose', '--print-certs', apk], text=True)
    [digest] = re.findall(r'^Signer #1 certificate SHA-256 digest: (\w+)$', output, re.M)
    return digest


def repack(base, bundle, revision, tools, key, output):
    base_hash = sha256(base.read_bytes()).hexdigest()
    if output.exists() or base_hash not in ROW_APK_HASHES:
        raise ValueError('Use the pinned row fixture and an unused output file')
    bundle_body = bundle.read_bytes()
    if not bundle_body.startswith(bytes.fromhex('c61fbc03c103191f')) or not re.fullmatch(r'[a-f0-9]{40}', revision):
        raise ValueError('Use a compiled Hermes bundle and full product revision')
    apksigner = tools / 'apksigner'
    zipalign = tools / 'zipalign'
    revisions = {'assets/index.android.bundle': bundle_body, 'assets/product-source-commit': revision.encode()}
    before = payloads(base)
    signer = certificate(base, apksigner)
    if not revisions.keys() <= before.keys():
        raise ValueError('The native fixture is missing product assets')
    with ZipFile(base) as source:
        certificate_check = subprocess.run(['/usr/bin/openssl', 'x509', '-inform', 'DER', '-noout', '-checkend', '0'],
            input=source.read('assets/fixture.der'), capture_output=True)
    if certificate_check.returncode:
        raise ValueError('Use a pinned row fixture with a currently valid loopback certificate')
    with tempfile.TemporaryDirectory() as temporary:
        unsigned = Path(temporary) / 'unsigned.apk'
        aligned = Path(temporary) / 'aligned.apk'
        with ZipFile(base) as source, ZipFile(unsigned, 'x') as target:
            for entry in source.infolist():
                if SIGNATURE.fullmatch(entry.filename):
                    continue
                clean = ZipInfo(entry.filename, entry.date_time)
                clean.compress_type = entry.compress_type
                clean.create_system = entry.create_system
                clean.external_attr = entry.external_attr
                clean.internal_attr = entry.internal_attr
                target.writestr(clean, revisions[entry.filename] if entry.filename in revisions else source.read(entry))
        subprocess.run([zipalign, '-P', '16', '4', unsigned, aligned], check=True)
        subprocess.run([apksigner, 'sign', '--ks', key, '--ks-key-alias', 'androiddebugkey',
                        '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', output, aligned], check=True)
    expected = {**before, **{name: (before[name][0], sha256(data).hexdigest()) for name, data in revisions.items()}}
    if payloads(output) != expected or certificate(output, apksigner) != signer or output.stat().st_size > 128 * 1024**2:
        raise ValueError('APK payloads, signature or size differed from the plan')
    subprocess.run([zipalign, '-c', '-P', '16', '4', output], check=True)
    return {'apkSha256': sha256(output.read_bytes()).hexdigest(), 'baseSha256': base_hash,
            'bytes': output.stat().st_size, 'unchangedEntries': len(before) - len(revisions), 'product': revision}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('revision')
    parser.add_argument('tools', type=Path)
    parser.add_argument('key', type=Path)
    parser.add_argument('output', type=Path)
    print(json.dumps(repack(**vars(parser.parse_args())), sort_keys=True))
