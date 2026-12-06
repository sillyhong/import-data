#!/usr/bin/env node

if (!['local', 'production'].includes(process.env.TASK_ENV)) {
  console.error('Set TASK_ENV=local or TASK_ENV=production before importing Nginx analytics history.');
  process.exit(2);
}

const analytics = require('../server/analytics/nginx-access');
const database = require('../importgenius/database/db');

async function main() {
  try {
    const processed = await analytics.importHistory();
    console.log(`[web-analytics] History import completed; processed ${processed} page-view records.`);
    process.exitCode = 0;
  } catch (error) {
    console.error('[web-analytics] History import failed:', error.message);
    process.exitCode = 1;
  } finally {
    await database.closePool();
  }
}

main();
