/**
 * 打包成绿色版文件夹。
 *
 * 布局（Electron 唯一可靠加载方式）:
 *   肥肥鱼\electron.exe
 *   肥肥鱼\resources\app\package.json   ← 入口清单必须在 app 目录内
 *   肥肥鱼\resources\app\app|core|ui|node_modules
 *   肥肥鱼\data\                          ← 用户数据
 */

import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const out = join(root, 'release', '肥肥鱼')
const dist = join(root, 'node_modules', 'electron', 'dist')

if (!existsSync(dist)) {
  console.error('找不到 Electron，请先运行 npm install')
  process.exit(1)
}

console.log('清理旧的发布目录…')
rmSync(join(root, 'release'), { recursive: true, force: true })
mkdirSync(out, { recursive: true })

console.log('复制 Electron 运行时…')
cpSync(dist, out, { recursive: true })
// default_app.asar 是 Electron 的兜底应用，会抢在我们的 app 前面
rmSync(join(out, 'resources', 'default_app.asar'), { force: true })

const appDir = join(out, 'resources', 'app')
mkdirSync(appDir, { recursive: true })

console.log('复制应用代码…')
for (const dir of ['app', 'core', 'ui']) {
  cpSync(join(root, dir), join(appDir, dir), { recursive: true })
}

console.log('复制运行时依赖…')
const npmDir = join(appDir, 'node_modules')
mkdirSync(npmDir, { recursive: true })

/**
 * pnpm 用符号链接组织依赖，复制时要按真实路径展开。
 * @param {string} from 源码路径
 * @param {string} to 目标路径
 */
function copyResolved(from, to) {
  const real = realpathSync(from)
  cpSync(real, to, { recursive: true, dereference: true })
}

for (const dep of ['@tencent-connect', 'silk-wasm', 'ws']) {
  const src = join(root, 'node_modules', dep)
  if (!existsSync(src)) {
    console.warn(`跳过缺失依赖: ${dep}`)
    continue
  }
  if (dep.startsWith('@')) {
    const scopeDir = join(npmDir, dep)
    mkdirSync(scopeDir, { recursive: true })
    for (const member of readdirSync(src)) {
      copyResolved(join(src, member), join(scopeDir, member))
    }
  } else {
    copyResolved(src, join(npmDir, dep))
  }
}

// 入口清单：必须在 resources/app 里，Electron 才知道要加载什么
writeFileSync(join(appDir, 'package.json'), JSON.stringify({
  name: 'feiyu-desktop',
  version: '1.0.0',
  private: true,
  main: 'app/main.cjs',
}, null, 2), 'utf8')

// 空数据目录
const dataDir = join(out, 'data')
for (const sub of ['sessions', 'plugins', 'media']) {
  mkdirSync(join(dataDir, sub), { recursive: true })
}
writeFileSync(
  join(dataDir, 'README.txt'),
  '这个文件夹保存你的设置和聊天记录。换电脑时整个程序文件夹拷走即可。',
  'utf8',
)

writeFileSync(join(out, '使用说明.txt'), [
  '肥肥鱼 · QQ 机器人桌面版',
  '',
  '1. 双击 「肥肥鱼.cmd」 启动（或双击 electron.exe）',
  '2. 在「接口」页填入 API Key（选 DeepSeek 官方预设）',
  '3. 在「机器人」页填入 QQ 机器人的 AppID 和 AppSecret',
  '4. 在「人格」页写机器人的性格',
  '5. 回到「运行」页点「开始运行」',
  '',
  '点右上角 ✕ 不会退出，会收进右下角托盘继续在线。',
  '要真正退出，右键托盘图标选「退出」。',
  '',
  '换电脑：把整个「肥肥鱼」文件夹拷过去即可，聊天记录都在 data 里。',
].join('\r\n'), 'utf8')

writeFileSync(
  join(out, '肥肥鱼.cmd'),
  ['@echo off', 'cd /d "%~dp0"', 'start "" "%~dp0electron.exe"'].join('\r\n'),
  'utf8',
)

writeFileSync(
  join(out, '肥肥鱼-静默启动.vbs'),
  [
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'sh.CurrentDirectory = dir',
    'sh.Run """" & dir & "\\electron.exe""", 0, False',
  ].join('\r\n'),
  'utf8',
)

console.log(`\n✅ 打包完成: ${out}`)
console.log('包含:', readdirSync(out).join(', '))
