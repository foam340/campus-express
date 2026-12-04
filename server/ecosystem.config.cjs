const app = {
  name: 'campus-express-api',
  script: './src/app.js',
  cwd: __dirname,
  instances: 1,
  exec_mode: 'fork',
  autorestart: true,
  max_memory_restart: '300M',
  kill_timeout: 10000,
  listen_timeout: 10000,
  env: { NODE_ENV: 'production' }
}

if (process.platform !== 'win32') {
  if (process.env.API_RUN_USER) app.uid = process.env.API_RUN_USER
  if (process.env.API_RUN_GROUP) app.gid = process.env.API_RUN_GROUP
  if (process.env.NODE_BIN) app.interpreter = process.env.NODE_BIN
}

module.exports = { apps: [app] }
