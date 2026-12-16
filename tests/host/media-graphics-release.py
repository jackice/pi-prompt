#!/usr/bin/env python3
"""无GUI发布候选证据：真实tarball安装/Pi发现/registry回滚与真实预览微基准。"""
import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import traceback

if not __debug__:
    raise RuntimeError('禁止 Python -O 跳过验收')
sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


# 复用现有真实安装/回滚流程和有效小PNG生成机制。
PACKAGE = module('graphics_release_package', HERE / 'media-h6-package.py')
PERFORMANCE = module('graphics_release_performance', HERE / 'media-h6-performance.py')


def source_hashes():
    paths = [ROOT / 'index.ts', ROOT / 'package.json', ROOT / 'package-lock.json', *sorted((ROOT / 'src').rglob('*.ts'))]
    return {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pi-bin', default=shutil.which('pi'))
    parser.add_argument('--output', type=Path, default=ROOT / 'docs/evidence/media-graphics-release.json')
    parser.add_argument('--bench-only', action='store_true', help='仅准备微基准，不签收发布候选')
    parser.add_argument('--keep-installed', type=Path, help='在尚不存在的/tmp子目录保留真实候选安装，供独立GUI验收')
    parser.add_argument('--gui-reference-tarball', type=Path, help='已完成GUI验收的旧包；仅允许文档差异，校验index及src逐字节一致')
    args = parser.parse_args()
    if args.bench_only and args.keep_installed:
        parser.error('--keep-installed不能与--bench-only合用')
    if args.gui_reference_tarball and not args.keep_installed:
        parser.error('--gui-reference-tarball须与--keep-installed合用')
    result = dict(schema=1, recordedAt=datetime.now(timezone.utc).isoformat(),
        scope='REAL_TARBALL_PI_DISCOVERY_REGISTRY_0_5_3_ROLLBACK_AND_PREVIEW_MICROBENCH_NO_GUI',
        status='FAIL', commands=[], sourceSha256=source_hashes(),
        harnessSha256={str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in
            [Path(__file__), HERE / 'media-graphics-bench.ts', HERE / 'media-h6-package.py', HERE / 'media-h6-package.ts',
             HERE / 'media-h6-performance.py', HERE / 'media-h5-text.py', HERE / 'media-h4-text.py', HERE / 'media-h1-text.py',
             HERE.parent / 'pty/composer-predictions.py']},
        limitations=['No GUI is opened; this report cannot sign G0-V or prove pixels/terminal ACK',
            'Package regression runs the public Pi production entry headlessly with images disabled: genuine text fallback, not graphical installation proof',
            'Local no-network provider only; registry downloads are permitted in isolated npm cache/HOME/prefix',
            'The established H6 package report graphicGate BLOCKED_UNCHANGED is historical text-only scope, not a new G0-V verdict',
            'Bench terminal facts are explicit measurement inputs, not a fabricated successful terminal probe',
            'Tiny 2x2 PNGs and 1000 synchronous renders per scale; no large-image peak claim',
            'No configured prepare-latency or RSS pass threshold exists; observed values are reported without inventing acceptance budgets',
            'No publish, commit, user-prefix install, or user-configuration mutation'])
    temporary = None
    try:
        assert args.pi_bin, 'Official Pi executable not found'
        with tempfile.TemporaryDirectory(prefix='graphics-release-', dir='/tmp') as temp:
            temporary = Path(temp).resolve()
            home = temporary / 'home'
            home.mkdir(mode=0o700)
            user_npmrc, global_npmrc = temporary / 'user.npmrc', temporary / 'global.npmrc'
            user_npmrc.touch()
            global_npmrc.touch()
            env = {'PATH': os.environ['PATH'], 'HOME': str(home), 'TMPDIR': str(temporary),
                   'PI_CODING_AGENT_DIR': str(temporary / 'agent'), 'PI_TELEMETRY': '0', 'PI_OFFLINE': '1',
                   'npm_config_cache': str(temporary / 'npm-cache'), 'npm_config_userconfig': str(user_npmrc),
                   'npm_config_globalconfig': str(global_npmrc)}
            result['isolation'] = {'temporaryRoot': str(temporary), 'inheritedEnvironmentKeys': ['PATH'],
                                   'userConfigurationInherited': False, 'graphicalWindowOpened': False}
            dependencies = {}
            for name, patterns in {
                '@jackice/pi-ui': ['dist/image/*.js'],
                '@earendil-works/pi-coding-agent': ['dist/utils/image-*.js'],
                '@silvia-odwyer/photon-node': ['*.js', '*.wasm'],
            }.items():
                directory = ROOT / 'node_modules' / name
                manifest = directory / 'package.json'
                paths = [manifest, *[path for pattern in patterns for path in sorted(directory.glob(pattern))]]
                dependencies[name] = {'version': json.loads(manifest.read_text())['version'],
                    'sha256': {str(path.relative_to(directory)): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}}
            result['benchmarkDependencies'] = dependencies
            files = []
            for index in range(8):
                path = temporary / f'tiny-{index + 1}.png'
                path.write_bytes(PERFORMANCE.h1.png())
                files.append(str(path))
            filelist = temporary / 'files.json'
            filelist.write_text(json.dumps(files))
            result['fixture'] = {'width': 2, 'height': 2, 'count': 8, 'bytesPerFile': Path(files[0]).stat().st_size,
                                 'sha256': hashlib.sha256(Path(files[0]).read_bytes()).hexdigest()}

            def run(label, argv, timeout):
                started = time.monotonic()
                try:
                    proc = subprocess.run(list(map(str, argv)), cwd=ROOT, env=env, capture_output=True, text=True, timeout=timeout)
                except subprocess.TimeoutExpired as error:
                    result['commands'].append({'label': label, 'argv': list(map(str, argv)), 'cwd': str(ROOT),
                        'exit': None, 'timeoutSeconds': timeout, 'stdout': (error.stdout or b'').decode() if isinstance(error.stdout, bytes) else error.stdout,
                        'stderr': (error.stderr or b'').decode() if isinstance(error.stderr, bytes) else error.stderr})
                    raise
                result['commands'].append({'label': label, 'argv': list(map(str, argv)), 'cwd': str(ROOT),
                    'exit': proc.returncode, 'elapsedSeconds': time.monotonic() - started, 'stdout': proc.stdout, 'stderr': proc.stderr})
                return proc

            bench = run('real-attachment-preview-microbenchmark',
                        ['node', '--import', 'tsx', HERE / 'media-graphics-bench.ts', filelist], 35)
            result['performance'] = json.loads(bench.stdout)
            if not args.bench_only:
                # 现有H6记录完整包成员摘要、每条实际命令/输出、
                # 公开Pi发现和保留会话的回滚证据；不改动其门槛。
                package_output = temporary / 'package.json'
                package = run('real-npm-tarball-install-pi-discovery-and-registry-rollback',
                              [sys.executable, HERE / 'media-h6-package.py', args.pi_bin, package_output], 180)
                if package_output.exists():
                    result['package'] = json.loads(package_output.read_text())
                result['packageExit'] = package.returncode
                if args.keep_installed:
                    assert package.returncode == 0, '包安装/回滚失败，不交付GUI候选入口'
                    kept = args.keep_installed.absolute()
                    assert kept.parent.resolve() == Path('/tmp').resolve() and not kept.exists(), '仅允许尚不存在的/tmp直接子目录'
                    kept.mkdir(mode=0o700)
                    archives = kept / 'archives'
                    archives.mkdir(mode=0o700)
                    packed = run('npm-pack-retained-gui-candidate',
                                 ['npm', 'pack', '--json', '--ignore-scripts', '--pack-destination', archives], 45)
                    assert packed.returncode == 0
                    metadata = json.loads(packed.stdout)[0]
                    archive = archives / metadata['filename']
                    archive_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
                    assert archive_sha == result['package']['candidate']['sha256'], 'GUI候选tarball必须与已验收包逐字节一致'
                    members = PACKAGE.member_hashes(archive)
                    assert members == result['package']['candidate']['members']
                    if args.gui_reference_tarball:
                        old_archive = args.gui_reference_tarball.resolve()
                        old_members = PACKAGE.member_hashes(old_archive)
                        production = sorted(name for name in members if name == 'index.ts' or name.startswith('src/'))
                        old_production = sorted(name for name in old_members if name == 'index.ts' or name.startswith('src/'))
                        assert production == old_production and all(members[name] == old_members[name] for name in production), 'GUI旧包与最终包生产文件必须逐字节一致'
                        changed = sorted(name for name in set(members) | set(old_members) if members.get(name) != old_members.get(name))
                        assert all(name.startswith('docs/') for name in changed), ('只允许文档变更', changed)
                        result['guiReferenceComparison'] = {'tarball': str(old_archive),
                            'sha256': hashlib.sha256(old_archive.read_bytes()).hexdigest(), 'changedMembers': changed,
                            'indexAndAllSourceMembersByteIdentical': True, 'productionMemberCount': len(production),
                            'onlyDocumentationChanged': True, 'guiMatrixRerun': False,
                            'reason': 'Production bytes match GUI-verified tarball; final tarball receives fresh install and rollback verification'}
                    prefix = kept / 'prefix'
                    installed = run('npm-install-retained-gui-candidate',
                                    ['npm', 'install', '--prefix', prefix, '--ignore-scripts', '--legacy-peer-deps',
                                     '--no-audit', '--no-fund', '--save-exact', archive], 45)
                    assert installed.returncode == 0
                    entry_root = prefix / 'node_modules/@jackice/pi-prompt'
                    assert PACKAGE.installed_hashes(entry_root) == members
                    result['retainedCandidate'] = {'root': str(kept), 'installedEntry': str(entry_root / 'index.ts'),
                        'tarball': str(archive), 'tarballSha256': archive_sha, 'installedMembersMatchVerifiedTarball': True,
                        'cleanupOwner': 'Main after independent GUI matrix completion', 'guiStatus': 'NOT_RUN_BY_THIS_DRIVER'}
            result['sourceSha256After'] = source_hashes()
            required = ['src/attachments/preview.ts', 'src/attachments/widget.ts', 'src/attachments/terminal.ts',
                        'src/config.ts', 'src/attachments/store.ts', 'src/attachments/commands.ts', 'src/integration/pi.ts']
            checks = {'sourceUnchangedDuringEvidence': result['sourceSha256'] == result['sourceSha256After'],
                      'requiredProductionDigestsPresent': all(path in result['sourceSha256'] for path in required),
                      'realPreviewMicrobenchmark': bench.returncode == 0 and result['performance']['status'] == 'PASS',
                      'realPackageInstallAndRollback': not args.bench_only and result.get('packageExit') == 0
                           and result.get('package', {}).get('gate', {}).get('status') == 'PASS',
                      'packageSourceMatchesFinalFreeze': not args.bench_only and all(result.get('package', {}).get('sourceSha256', {}).get(path) == digest
                           for path, digest in result['sourceSha256'].items() if path != 'package-lock.json')}
            result['checks'] = checks
            result['status'] = 'PASS' if all(checks.values()) else ('PREPARATION_ONLY' if args.bench_only and checks['realPreviewMicrobenchmark'] else 'FAIL')
    except Exception as error:
        result.update(error=str(error), traceback=traceback.format_exc())
    finally:
        result['temporaryRootRemoved'] = temporary is not None and not temporary.exists()
        if not result['temporaryRootRemoved']:
            result['status'] = 'FAIL'
        rendered = json.dumps(result, ensure_ascii=False, indent=2)
        if temporary:
            rendered = rendered.replace(str(temporary), '<sandbox>')
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered + '\n')
        summary = ['# 图形发布候选证据（无GUI）', '', f"状态：**{result['status']}**", '',
                   '本报告不签收G0-V。包安装回归采用真实无图形宿主，验证文本降级，不冒充GUI验收。', '',
                   '## 实际命令', '']
        for command in result['commands']:
            summary += [f"- `{shlex.join(command['argv'])}` — 退出码 `{command['exit']}`"]
        if result.get('retainedCandidate'):
            summary += ['', '## 独立GUI验收入口', '',
                        f"- 真实安装入口：`{result['retainedCandidate']['installedEntry']}`",
                        f"- tarball SHA-256：`{result['retainedCandidate']['tarballSha256']}`",
                        '- 安装文件逐一匹配已验收tarball；本驱动不执行GUI，验收后由主会话清理保留目录。']
        if result.get('guiReferenceComparison'):
            comparison = result['guiReferenceComparison']
            summary += ['', '## 与已验收GUI包的关系', '',
                        f"- 旧GUI包SHA-256：`{comparison['sha256']}`。",
                        '- 已逐字节校验index.ts及全部src成员完全一致，最终包只存在以下文档差异：',
                        *[f'- `{name}`' for name in comparison['changedMembers']],
                        '- 不重复整套GUI矩阵；本轮对最终tarball重新执行真实安装、公开Pi入口图片/纯图/视频提交及旧registry包回滚。']
        summary += ['', '## 检查结果', '', '```json', json.dumps(result.get('checks', {}), ensure_ascii=False, indent=2), '```', '',
                    '## 范围与限制', '',
                    '- 不打开GUI窗口，不提供像素或终端确认凭据；图形签收由独立实机证据负责。',
                    '- 包回归通过公开Pi生产入口运行，关闭图片显示后验证真实文本降级。',
                    '- 仅使用本地无网络provider；公开registry下载限于隔离npm缓存、HOME与prefix。',
                    '- 复用H6报告中的graphicGate=BLOCKED_UNCHANGED是历史文本验收范围，不是本轮G0-V结论。',
                    '- 微基准显式提供测量用终端事实，不将其当作探测成功。',
                    '- 微基准使用项目依赖的公开codec 1.7.0；包安装及GUI使用官方Pi 1.9.1，二者证据边界不同，不声称codec版本一致。',
                    '- 仅测1/2/4/8张2×2小PNG，每个规模同步渲染和静态渲染各1000次，不证明大图峰值。',
                    '- RSS与准备耗时仅记录观测值；无既定验收阈值，不虚构内存回落或延迟通过条件。',
                    '- 不发布、不提交、不安装到用户prefix、不修改用户配置。']
        if result.get('error'):
            summary += ['', '## 失败证据', '', '```', result['error'], '```']
        markdown = '\n'.join(summary) + '\n'
        if temporary:
            markdown = markdown.replace(str(temporary), '<sandbox>')
        args.output.with_suffix('.md').write_text(markdown)
    print(json.dumps({key: result.get(key) for key in ['status', 'checks', 'error']}, ensure_ascii=False, indent=2))
    return 0 if result['status'] in ('PASS', 'PREPARATION_ONLY') else 1


if __name__ == '__main__':
    raise SystemExit(main())
