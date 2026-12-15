import {readdirSync,readFileSync} from 'node:fs';

// Database tests are moved to their required harness, never silently skipped.
export const harnesses = readdirSync('scripts').filter(name=>/^test-.*\.sh$/.test(name));
export const dedicated = new Map();
for(const name of harnesses) {
  for(const match of readFileSync(`scripts/${name}`,'utf8').matchAll(/server\/[A-Za-z0-9_.-]+\.(?:test|integration)\.ts/g)) dedicated.set(match[0],name);
}
export const extraFixtures = {
  'permissions':['server/permissionsHardening.postgres.test.ts'],
  'ledger':['server/partnerFinancialHardening.postgres.test.ts'],
  'invitation-read':['server/partnerInvitationRead.postgres.test.ts'],
};
for(const [suite,files] of Object.entries(extraFixtures)) for(const file of files) dedicated.set(file,`extra:${suite}`);
export const operationsFixtures = [
  'server/operationsStock.test.ts','server/operationsPromotion.test.ts','server/operationsDraft.test.ts',
  'server/operationsSimulation.test.ts','server/operationsDetails.test.ts','server/operationsPartnerCode.test.ts',
  'server/blackFridayCheckout.postgres.test.ts',
  'server/islandPostalCheckout.postgres.test.ts',
  'server/rppCheckout.postgres.test.ts',
];
for(const file of operationsFixtures) dedicated.set(file,'operations-rehearsal');
export const allTests = ['server','tests'].flatMap(directory=>readdirSync(directory).filter(name=>name.endsWith('.test.ts')).map(name=>`${directory}/${name}`)).sort();
export const unitTests = allTests.filter(file=>!dedicated.has(file));
// A new database test must acquire an explicit fixture owner before CI accepts it.
for(const file of unitTests) {
  if(file.includes('.postgres.') || /new (?:pg\.)?Pool\(/.test(readFileSync(file,'utf8'))) throw Error(`Unassigned database fixture: ${file}`);
}
