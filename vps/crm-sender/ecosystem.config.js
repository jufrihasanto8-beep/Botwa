// pm2 start ecosystem.config.js  ->  proses "crm-botwa" (1 instance, tanpa cluster)
module.exports = {
  apps: [{
    name: 'crm-botwa',
    script: 'index.js',
    cwd: '/root/crm-botwa',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    max_memory_restart: '200M',
    kill_timeout: 25000,           // beri waktu kiriman yang sedang jalan selesai
    env: {
      CRM_ENV_FILE: '/root/baileys-botwa/.env',   // SUPABASE_URL, SUPABASE_SERVICE_KEY, WEBHOOK_SECRET dibaca dari sini
      CRM_GATEWAY_URL: 'http://127.0.0.1:3003',
    },
  }],
};
