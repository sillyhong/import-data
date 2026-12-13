#!/usr/bin/env node

if (!['local', 'production'].includes(process.env.TASK_ENV)) {
  console.error('Set TASK_ENV=local or TASK_ENV=production before backfilling analytics IPs.');
  process.exit(2);
}

const analytics = require('../server/analytics/nginx-access');
const database = require('../importgenius/database/db');

async function main() {
  try {
    const processed = await analytics.backfillVisitorIps();
    console.log('[web-analytics] Processed ' + processed + ' historical page-view records for IP lookup.');
    process.exitCode = 0;
  } catch (error) {
    console.error('[web-analytics] Historical IP backfill failed:', error.message);
    process.exitCode = 1;
  } finally {
    await database.closePool();
  }
}

main();
