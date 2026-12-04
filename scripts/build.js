const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const aliases = { development:'dev', test:'test', production:'prod' }
const environment = process.argv[2] || 'development'
const newWechatApp = process.argv[3] === '--wechat-direct'
if (process.argv[3] && (!newWechatApp || environment !== 'production')) throw new Error('Unsupported build option')
const alias = aliases[environment]
if (!alias) throw new Error(`Unsupported environment: ${environment}`)

const root = path.resolve(__dirname, '..')
const distRoot = path.resolve(root, 'dist')
const target = path.resolve(distRoot, newWechatApp ? 'wechat-pay-preview' : environment)
if (!target.startsWith(`${distRoot}${path.sep}`)) throw new Error('Unsafe build target')
const env = { ...require(path.join(root,'config',`env.${alias}.js`)) }
if (newWechatApp) {
  const appId = process.env.WECHAT_NEW_APP_ID
  if (!/^wx[0-9a-z]{16}$/i.test(appId || '') || appId === env.appId) throw new Error('Set WECHAT_NEW_APP_ID to the new mini program AppID')
  if (fs.existsSync(target)) throw new Error('Move the existing wechat-pay-preview directory aside before rebuilding')
  Object.assign(env, { appId, wechatDirectPay: true })
}
const productionConfig = `${env.appId}${env.apiBaseUrl}${env.uploadBaseUrl}${env.downloadBaseUrl}${env.webBaseUrl}`
if (environment === 'production' && /REPLACE|example\.edu/.test(productionConfig)) {
  throw new Error('Production AppID or service domain still contains placeholder values.')
}

const npmBuild = spawnSync(process.execPath, [path.join(__dirname,'build-npm.js')], {stdio:'inherit'})
if (npmBuild.status !== 0) process.exit(npmBuild.status || 1)

const validation = spawnSync(process.execPath, [path.join(__dirname,'validate.js')], {stdio:'inherit'})
if (validation.status !== 0) process.exit(validation.status || 1)

if (!newWechatApp) fs.rmSync(target, {recursive:true, force:true})
fs.mkdirSync(distRoot, {recursive:true})
fs.mkdirSync(target)
// .claude / .agents 是本地工具目录（Claude Code 的配置与 skills），不参与小程序运行，但曾被整目录复制进
// dist/production 并随包上传微信（dist/production/.claude/settings.local.json 实际存在过）。新增工具目录一律加这里。
const ignored = new Set(['dist','node_modules','.git','.vscode','.claude','.agents','.workbuddy','.deploy-tmp','scripts','deploy','docs','admin-web','server','design-prototypes','ui-proposals'])
const ignoredFiles = new Set(['package.json','package-lock.json','project.private.config.json','jsconfig.json','README.md','CHANGELOG.md'])
const allowedExtensions = new Set(['.js','.json','.wxml','.wxss','.webp','.png','.jpg','.jpeg','.svg'])

function copyDirectory(source, destination) {
  fs.mkdirSync(destination, {recursive:true})
  for (const entry of fs.readdirSync(source, {withFileTypes:true})) {
    if (ignored.has(entry.name) || ignoredFiles.has(entry.name)) continue
    // 根目录下以下划线开头的是本地维护脚本，不属于小程序运行代码。
    if (source === root && entry.isFile() && /^_.*\.js$/.test(entry.name)) continue
    const from = path.join(source,entry.name)
    const to = path.join(destination,entry.name)
    if (entry.isDirectory()) copyDirectory(from,to)
    else if (allowedExtensions.has(path.extname(entry.name)) || ['sitemap.json','project.config.json'].includes(entry.name)) fs.copyFileSync(from,to)
  }
}
copyDirectory(root,target)

if (newWechatApp) {
  fs.writeFileSync(path.join(target,'config','env.prod.js'), `module.exports = ${JSON.stringify(env,null,2)}\n`)
  const appPath = path.join(target,'app.json')
  const app = JSON.parse(fs.readFileSync(appPath,'utf8').replace(/^\uFEFF/,''))
  app.entryPagePath = 'pages/user/home/home'
  app.pages = [app.entryPagePath, ...app.pages.filter(page => page !== app.entryPagePath)]
  fs.writeFileSync(appPath, `${JSON.stringify(app,null,2)}\n`)
}
fs.writeFileSync(path.join(target,'config','current.js'), `module.exports = require('./env.${alias}')\n`)
for (const candidate of ['dev','test','prod']) {
  if (candidate !== alias) fs.rmSync(path.join(target,'config',`env.${candidate}.js`), {force:true})
}
const projectPath = path.join(target,'project.config.json')
const project = JSON.parse(fs.readFileSync(projectPath,'utf8').replace(/^\uFEFF/,''))
project.appid = env.appId
project.projectname = newWechatApp ? 'campus-express-wechat-pay-preview' : `campus-express-${alias}`
project.setting.urlCheck = environment === 'production'
project.setting.compileHotReLoad = environment !== 'production'
fs.writeFileSync(projectPath, `${JSON.stringify(project,null,2)}\n`)
console.log(`Build completed: ${path.relative(root,target)}`)
