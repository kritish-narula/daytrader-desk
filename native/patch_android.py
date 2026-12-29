"""Applied in CI after `npx cap add android`: native plugin, manifest hardening, release signing."""
import pathlib, re, shutil, os
A = pathlib.Path('android/app')
pkg = A / 'src/main/java/com/boomai/daytraderdesk'
pkg.mkdir(parents=True, exist_ok=True)
for f in ('MainActivity.java', 'ScanService.java', 'ScanKeeperPlugin.java', 'LocalAlarms.java', 'LocalAlarmReceiver.java', 'BgRunner.java'):
    shutil.copy(pathlib.Path('native') / f, pkg / f)
m = A / 'src/main/AndroidManifest.xml'; x = m.read_text()
perms = ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK',
         'android.permission.RECEIVE_BOOT_COMPLETED', 'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'android.permission.USE_EXACT_ALARM', 'android.permission.ACCESS_NETWORK_STATE']
for p in perms:
    if p not in x:
        x = x.replace('</manifest>', f'    <uses-permission android:name="{p}" />\n</manifest>')
# exact alarms (Local mode): USE_EXACT_ALARM is granted at install on Android 13+ (sideloaded app); SCHEDULE_EXACT_ALARM covers Android 12
if 'SCHEDULE_EXACT_ALARM' not in x:
    x = x.replace('</manifest>', '    <uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32" />\n</manifest>')
x = x.replace('android:allowBackup="true"', 'android:allowBackup="false" android:fullBackupContent="false"')
if 'android:allowBackup' not in x:
    x = x.replace('<application', '<application android:allowBackup="false"', 1)
if 'ScanService' not in x:
    x = x.replace('</application>', '        <service android:name=".ScanService" android:exported="false" android:stopWithTask="true" android:foregroundServiceType="dataSync" />\n    </application>')
if 'LocalAlarmReceiver' not in x:
    x = x.replace('</application>', '''        <receiver android:name=".LocalAlarmReceiver" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED" />
                <action android:name="android.intent.action.QUICKBOOT_POWERON" />
            </intent-filter>
        </receiver>
    </application>''')
m.write_text(x)
assert 'LocalAlarmReceiver' in x and 'USE_EXACT_ALARM' in x and 'ScanService' in x, 'manifest patch failed'
# release signing from env (GitHub secrets); falls back to debug build when absent
g = A / 'build.gradle'; s = g.read_text()
if os.environ.get('KS_FILE') and 'signingConfigs' not in s:
    s = s.replace('buildTypes {', '''signingConfigs {
        release {
            storeFile file("release.keystore")
            storePassword System.getenv("KS_PASS")
            keyAlias "dtd"
            keyPassword System.getenv("KS_PASS")
        }
    }
    buildTypes {''', 1)
    s = re.sub(r'(release\s*\{)(\s*minifyEnabled)', r'\1\n            signingConfig signingConfigs.release\2', s, count=1)
s += '\nconfigurations.all { exclude group: "org.jetbrains.kotlin", module: "kotlin-stdlib-jdk7"; exclude group: "org.jetbrains.kotlin", module: "kotlin-stdlib-jdk8" }\n'
g.write_text(s)
# versionCode must rise every build so Android accepts the update over the installed app
run = int(os.environ.get('GITHUB_RUN_NUMBER', '1'))
s = re.sub(r'versionCode\s+\d+', f'versionCode {run}', s, count=1)
s = re.sub(r'versionName\s+"[^"]*"', f'versionName "1.{run}"', s, count=1)
g.write_text(s)
print('android patched; release signing:', bool(os.environ.get('KS_FILE')), '· versionCode', run)
