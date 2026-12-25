#!/usr/bin/env python3
"""
Kairos 照片整理器 APK 构建脚本（不依赖 Gradle / Android Studio）

做的事情：
  1. 把 web/ 下的页面同步到 android/assets/www；
  2. aapt2 编译资源并打包 AndroidManifest；
  3. javac 编译 Java 源码（含原生 MediaStore 桥）；
  4. d8 转成 classes.dex，合并进 APK；
  5. zipalign + apksigner 签名，输出 dist/KairosOrganizer.apk。

用法（在项目根目录）：
  python android/build_apk.py
可选环境变量：
  JAVA_HOME、ANDROID_HOME、KAIROS_ORGANIZER_KEYSTORE_PASSWORD
"""

import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

ANDROID_DIR = Path(__file__).resolve().parent
PROJECT = ANDROID_DIR.parent
BUILD_DIR = ANDROID_DIR / 'build'
ASSETS_DIR = ANDROID_DIR / 'assets'
WWW_DIR = ASSETS_DIR / 'www'
WEB_DIR = PROJECT / 'web'
RES_DIR = ANDROID_DIR / 'res'
JAVA_DIR = ANDROID_DIR / 'java'
MANIFEST = ANDROID_DIR / 'AndroidManifest.xml'
DIST_DIR = PROJECT / 'dist'
KEYSTORE_DIR = ANDROID_DIR / 'keystore'
KEYSTORE = KEYSTORE_DIR / 'kairos-organizer-release.jks'
KEY_ALIAS = 'kairos-organizer'


def load_key_password():
    password = (
        os.environ.get('KAIROS_ORGANIZER_KEYSTORE_PASSWORD')
        or os.environ.get('KAIROS_KEYSTORE_PASSWORD')
    )
    if not password:
        password_file = KEYSTORE_DIR / 'password.txt'
        if password_file.is_file():
            password = password_file.read_text(encoding='utf-8').strip()
    return password


KEY_PASSWORD = load_key_password()
PACKAGE = 'com.kairos.organizer'
APK_NAME = 'KairosOrganizer.apk'
MIN_SDK = '30'


def fail(message: str):
    print('\n[构建失败] ' + message, file=sys.stderr)
    sys.exit(1)


def run(cmd, what: str, cwd=None, quiet=True):
    proc = subprocess.run(
        [str(x) for x in cmd], cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding='utf-8', errors='replace'
    )
    if proc.returncode != 0:
        print(proc.stdout)
        fail(f'{what} 失败（退出码 {proc.returncode}）')
    return proc.stdout.strip()


def find_java_bin() -> Path:
    candidates = []
    if os.environ.get('JAVA_HOME'):
        candidates.append(Path(os.environ['JAVA_HOME']) / 'bin')
    which = shutil.which('java')
    if which:
        candidates.append(Path(which).resolve().parent)
    candidates += [
        Path(r'C:\Users\Administrator\AppData\Roaming\.minecraft\runtime\java-runtime-delta\bin'),
        Path(r'C:\Program Files\Android\Android Studio\jbr\bin'),
        Path(r'C:\Program Files\Java\jdk-21\bin'),
    ]
    for folder in candidates:
        if (folder / 'java.exe').is_file() and (folder / 'javac.exe').is_file():
            return folder
    fail('找不到 JDK（需要 java.exe、javac.exe、keytool.exe）。请设置 JAVA_HOME。')


def version_key(path: Path):
    return [int(x) for x in re.findall(r'\d+', path.name)]


def find_sdk() -> Path:
    candidates = []
    for env_name in ('ANDROID_HOME', 'ANDROID_SDK_ROOT'):
        if os.environ.get(env_name):
            candidates.append(Path(os.environ[env_name]))
    candidates += [
        Path(r'E:\123stop\Tools\AndroidSDK'),
        Path(r'C:\Android\Sdk'),
        Path(r'C:\Users\Administrator\AppData\Local\Android\Sdk'),
    ]
    for folder in candidates:
        if (folder / 'build-tools').is_dir() and (folder / 'platforms').is_dir():
            return folder
    fail('找不到 Android SDK（需要 build-tools 与 platforms）。请设置 ANDROID_HOME。')


def find_build_tools(sdk: Path) -> Path:
    folders = [p for p in (sdk / 'build-tools').iterdir() if (p / 'aapt2.exe').is_file() and (p / 'lib' / 'd8.jar').is_file()]
    if not folders:
        fail('Android SDK 里没有可用的 build-tools（需要 aapt2.exe 与 lib/d8.jar）。')
    return sorted(folders, key=version_key)[-1]


def find_android_jar(sdk: Path) -> Path:
    jars = []
    for jar in (sdk / 'platforms').glob('android-*/android.jar'):
        m = re.search(r'android-(\d+)', jar.parent.name)
        if m:
            jars.append((int(m.group(1)), jar))
    if not jars:
        fail('Android SDK 里没有可用的 platform android.jar。')
    return sorted(jars)[-1][1]


def sync_web_assets():
    if WWW_DIR.exists():
        shutil.rmtree(WWW_DIR)
    WWW_DIR.mkdir(parents=True)
    if not (WEB_DIR / 'index.html').is_file():
        fail('web/index.html 不存在')
    shutil.copy2(WEB_DIR / 'index.html', WWW_DIR / 'index.html')
    for name in ('css', 'js', 'assets'):
        src = WEB_DIR / name
        if src.is_dir():
            shutil.copytree(src, WWW_DIR / name)
    for junk in list(WWW_DIR.rglob('*.bak')) + list(WWW_DIR.rglob('.DS_Store')):
        junk.unlink(missing_ok=True)
    print(f'  网页资源已同步：{len(list(WWW_DIR.rglob("*")))} 个文件/目录')


def ensure_keystore(java_bin: Path):
    if KEYSTORE.exists():
        return
    KEYSTORE_DIR.mkdir(parents=True, exist_ok=True)
    keytool = java_bin / 'keytool.exe'
    run([
        keytool, '-genkeypair', '-v',
        '-keystore', KEYSTORE, '-storepass', KEY_PASSWORD, '-keypass', KEY_PASSWORD,
        '-alias', KEY_ALIAS, '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000',
        '-dname', 'CN=Kairos Organizer, OU=Kairos, O=Kairos, L=Local, ST=Local, C=CN', '-noprompt'
    ], '生成签名密钥')
    print(f'  已生成新签名密钥：{KEYSTORE}')
    print('  ！请备份这个文件；以后升级 App 必须用同一个密钥签名。')


def main():
    print('Kairos 照片整理器 APK 构建')
    if not KEY_PASSWORD:
        fail('缺少签名口令：请设置环境变量 KAIROS_ORGANIZER_KEYSTORE_PASSWORD，'
             '或在 android/keystore/password.txt 中保存口令。')
    java_bin = find_java_bin()
    sdk = find_sdk()
    build_tools = find_build_tools(sdk)
    android_jar = find_android_jar(sdk)
    java = java_bin / 'java.exe'
    javac = java_bin / 'javac.exe'
    aapt2 = build_tools / 'aapt2.exe'
    zipalign = build_tools / 'zipalign.exe'
    d8_jar = build_tools / 'lib' / 'd8.jar'
    apksigner_jar = build_tools / 'lib' / 'apksigner.jar'
    print(f'  JDK：{java_bin.parent}')
    print(f'  SDK：{sdk}（build-tools {build_tools.name}，platform {android_jar.parent.name}）')

    sync_web_assets()

    if BUILD_DIR.exists():
        shutil.rmtree(BUILD_DIR)
    build = BUILD_DIR
    gen_dir = build / 'gen'
    classes_dir = build / 'classes'
    dex_dir = build / 'dex'
    for folder in (gen_dir, classes_dir, dex_dir):
        folder.mkdir(parents=True)

    base_apk = build / 'base.apk'
    res_zip = build / 'res.zip'
    unsigned_apk = build / 'unsigned.apk'
    aligned_apk = build / 'aligned.apk'

    print('  [1/5] aapt2 编译资源…')
    run([aapt2, 'compile', '--dir', RES_DIR, '-o', res_zip], 'aapt2 compile')

    print('  [2/5] aapt2 链接资源与 AndroidManifest…')
    run([
        aapt2, 'link', '-o', base_apk, '-I', android_jar, '--manifest', MANIFEST,
        '-R', res_zip, '-A', ASSETS_DIR, '--java', gen_dir, '--auto-add-overlay'
    ], 'aapt2 link')

    print('  [3/5] javac 编译 Java 源码…')
    sources = sorted(JAVA_DIR.rglob('*.java'))
    if not sources:
        fail('android/java 下没有 Java 源码')
    sources += sorted(gen_dir.rglob('*.java'))
    run([
        javac, '-encoding', 'UTF-8', '--release', '8', '-classpath', android_jar,
        '-d', classes_dir, *sources
    ], 'javac')

    print('  [4/5] d8 转换 classes.dex…')
    class_files = sorted(classes_dir.rglob('*.class'))
    if not class_files:
        fail('没有生成任何 .class 文件')
    run([
        java, '-cp', d8_jar, 'com.android.tools.r8.D8', '--release', '--min-api', MIN_SDK,
        '--lib', android_jar, '--output', dex_dir, *class_files
    ], 'd8')
    dex_file = dex_dir / 'classes.dex'
    if not dex_file.is_file():
        fail('d8 没有生成 classes.dex')

    # 合并 classes.dex 到 aapt2 生成的 APK 中
    with zipfile.ZipFile(base_apk, 'r') as zin, zipfile.ZipFile(unsigned_apk, 'w', zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename == 'classes.dex' or item.filename.startswith('META-INF/'):
                continue
            data = zin.read(item.filename)
            info = zipfile.ZipInfo(item.filename, date_time=item.date_time)
            info.compress_type = item.compress_type
            info.external_attr = item.external_attr
            zout.writestr(info, data)
        zout.write(dex_file, 'classes.dex')

    ensure_keystore(java_bin)

    print('  [5/5] zipalign 对齐、apksigner 签名…')
    run([zipalign, '-f', '-p', '4', unsigned_apk, aligned_apk], 'zipalign')
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    out_apk = DIST_DIR / APK_NAME
    if out_apk.exists():
        out_apk.unlink()
    run([
        java, '-jar', apksigner_jar, 'sign', '--ks', KEYSTORE, '--ks-key-alias', KEY_ALIAS,
        '--ks-pass', f'pass:{KEY_PASSWORD}', '--key-pass', f'pass:{KEY_PASSWORD}',
        '--out', out_apk, aligned_apk
    ], 'apksigner sign')

    verify = run([java, '-jar', apksigner_jar, 'verify', '--verbose', '--print-certs', out_apk], 'apksigner verify')
    badging = run([aapt2, 'dump', 'badging', out_apk], 'aapt2 dump badging')
    size_mb = out_apk.stat().st_size / (1024 * 1024)
    print('\n构建成功：' + str(out_apk) + f'（{size_mb:.2f} MB）')
    for line in badging.splitlines():
        if line.startswith(('package:', 'sdkVersion:', 'targetSdkVersion:', 'application-label:', 'launchable-activity:')):
            print('  ' + line)
    for line in verify.splitlines():
        if line.startswith(('Verifies', 'Verified using', 'Signer #1 certificate DN:', 'Signer #1 certificate SHA-256 digest:')):
            print('  ' + line)
    print('\n安装到已连接的手机：')
    print(f'  adb install -r "{out_apk}"')


if __name__ == '__main__':
    main()
