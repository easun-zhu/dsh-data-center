/**
 * Release gate: real-server matrices are required, not optional or silently skipped.
 * OceanBase is an optional real-server matrix; its Oracle tenant remains an enterprise-only check.
 */
const required = ['DC_MYSQL_URL', 'DC_PG14_URL', 'DC_PG17_URL', 'DC_ORACLE_URL']
const missing = required.filter((name) => (process.env[name] ?? '').trim() === '')
if (missing.length > 0) {
  console.error(`verify:release requires real database URLs: missing ${missing.join(', ')}`)
  console.error('Start the local Docker databases and set the DC_*_URL variables before running this gate.')
  process.exit(1)
}
const optional = ['DC_OB_URL', 'DC_OB_ODP_URL', 'DC_OB_CLUSTER']
for (const name of optional) {
  if ((process.env[name] ?? '').trim() === '') console.log(`check-release-env: optional ${name} not set (its OceanBase matrix stays skipped)`)
}
console.log('check-release-env: OK')
